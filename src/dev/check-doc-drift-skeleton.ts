// 문서↔코드 정합성 게이트의 설계 뼈대 검사: `docs/architecture.md`의 불변식 표가 실제 게이트를 가리키는지, TLA+ 규칙 이름·
// 계층 규칙 표·보호 구역 목록·`bun run check` 단계가 코드와 같은지, 표면 예산(명령·설정 키·호스트 도구 수 등)을 넘지 않는지,
// 명령·호스트 도구가 문서에 있는지. `check-doc-drift.ts`가 부른다. 그 문서가 없는 트리에서는 아무것도 보지 않는다.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FORBIDDEN_LAYERS } from "./check-layers";

type Finding = { kind: string; doc: string; token: string; why: string };
type DocLine = { n: number; text: string };
/** `check-doc-drift.ts`의 `Doc` 가운데 이 검사가 읽는 부분. */
export type SkeletonDoc = { rel: string; lines: DocLine[]; pathsOnly: boolean };
/** `check-doc-drift.ts`의 `Facts` 가운데 이 검사가 읽는 부분. */
export interface SkeletonFacts {
	root: string;
	commands: Map<string, Set<string>>;
	chatCommands: Set<string>;
	rootKeys: string[];
	gates: string[];
	srcText: string;
}
/** 통과 모델(`broken-*`가 아닌 `.cfg`)이 검사하는 규칙과, 깨진 모델까지 합친 전체 규칙 이름. */
export interface TlaRules {
	all: Set<string>;
	passing: Set<string>;
}

/** 게이트가 아직 없는 불변식이 게이트 칸에 적는 글자. 이 행 수가 `ungated-invariants` 예산이다. */
export const NO_GATE = "게이트 없음";
/** 정했지만 코드가 아직 따르지 않는 규칙에 붙이는 표시. 이 표시가 붙은 줄 수가 `pending-landings` 예산이다. */
const PENDING = "(착지 전";
const ARCH = "docs/architecture.md";
const LAYER_HEAD = /^\| 계층 \| import하면 안 되는 계층 \|/;
const FRAGMENT_HEAD = /^\| 어디 \| 조각\(순서대로\) \| 언제 \| 상한 \| 만드는 곳 \|/;
const NO_CAP = "상한 없음";
const FIXED_TEXT = "고정 문구";
const BUDGET_HEAD = /^\| 지표 \| 기준선 \| 예산 \|/;
const OWNER_DOC_CAP = /^export const (?:SOUL|OWNER_NOTES|CONTEXT_MAP|PERSONA)_MAX_BYTES = (\d+);/gm;
const GATE_FILE = /^(?:test|src\/dev|scripts|spec)\/[\w./-]+$/;
const TICKED = /`([^`\n]+)`/g;

const finding = (kind: string, n: number, token: string, why: string): Finding => ({
	kind,
	doc: n > 0 ? `${ARCH}:${n}` : ARCH,
	token,
	why,
});
const cells = (line: string): string[] =>
	line
		.split("|")
		.slice(1, -1)
		.map((c) => c.trim());
const ticked = (text: string): string[] => [...text.matchAll(TICKED)].map((m) => m[1] ?? "");

/** 머리 행이 `head`에 맞는 표의 본문 행(구분 행 다음부터 표가 끝날 때까지). 표가 없으면 undefined. */
function tableRows(doc: SkeletonDoc, head: RegExp): DocLine[] | undefined {
	const at = doc.lines.findIndex((l) => head.test(l.text));
	if (at < 0) return undefined;
	const rows: DocLine[] = [];
	for (const line of doc.lines.slice(at + 2)) {
		if (!line.text.startsWith("|")) break;
		rows.push(line);
	}
	return rows;
}

const invariantRows = (arch: SkeletonDoc): DocLine[] => arch.lines.filter((l) => /^\| I\d+ \|/.test(l.text));

/** 불변식 행은 I1부터 차례로 이어지고, 게이트 칸은 실제로 있는 게이트 하나 이상이거나 `게이트 없음`이어야 한다. */
export function checkInvariantGates(
	arch: SkeletonDoc,
	tla: ReadonlySet<string>,
	scripts: ReadonlySet<string>,
	exists: (rel: string) => boolean,
): Finding[] {
	const rows = invariantRows(arch);
	if (rows.length === 0) return [finding("invariant", 0, "I1", "불변식 표(`| I1 |`로 시작하는 행)가 없음")];
	const out: Finding[] = [];
	rows.forEach((line, i) => {
		const row = cells(line.text);
		const id = row[0] ?? "";
		const gate = row.at(-1) ?? "";
		if (id !== `I${i + 1}`)
			out.push(finding("invariant", line.n, id, `I${i + 1} 차례가 아님(번호는 이어 붙이고 다시 쓰지 않는다)`));
		if (gate.includes(NO_GATE)) {
			for (const t of ticked(gate))
				if (GATE_FILE.test(t) && !exists(t))
					out.push(finding("invariant", line.n, id, `게이트 칸이 가리키는 파일 \`${t}\`이 없음`));
			return;
		}
		const real = ticked(gate).some(
			(t) => tla.has(t) || (GATE_FILE.test(t) && exists(t)) || scripts.has(/^bun run ([\w:-]+)/.exec(t)?.[1] ?? ""),
		);
		if (!real)
			out.push(
				finding(
					"invariant",
					line.n,
					id,
					`게이트 칸에 실제 게이트(있는 테스트·검사 파일, TLA+ 규칙, bun run 스크립트)가 없음. 없으면 "${NO_GATE}"으로 적는다`,
				),
			);
	});
	return out;
}

/** `spec/tla/<모델>/*.cfg`의 INVARIANTS·PROPERTIES 아래 이름. */
export function readTlaRules(root: string): TlaRules {
	const rules: TlaRules = { all: new Set(), passing: new Set() };
	const base = join(root, "spec", "tla");
	for (const model of existsSync(base) ? readdirSync(base, { withFileTypes: true }) : []) {
		if (!model.isDirectory()) continue;
		for (const file of readdirSync(join(base, model.name)).filter((f) => f.endsWith(".cfg"))) {
			let listing = false;
			for (const line of readFileSync(join(base, model.name, file), "utf8").split("\n")) {
				if (/^\S/.test(line)) listing = /^(?:INVARIANTS?|PROPERTIES|PROPERTY)\b/.test(line);
				else if (listing && /^\s+\w+\s*$/.test(line)) {
					rules.all.add(line.trim());
					if (!file.startsWith("broken-")) rules.passing.add(line.trim());
				}
			}
		}
	}
	return rules;
}

/** 문서가 `TLA+` 뒤에 적은 규칙 이름은 모델에 있어야 하고, 통과 모델의 규칙(`TypeOK` 제외)은 문서에 한 번은 나와야 한다. */
export function checkTlaNames(arch: SkeletonDoc, rules: TlaRules): Finding[] {
	const out: Finding[] = [];
	const named = new Set<string>();
	for (const line of arch.lines)
		for (const m of line.text.matchAll(/TLA\+ ((?:`\w+`(?:[·,] ?)?)+)/g))
			for (const name of ticked(m[1] ?? "")) {
				named.add(name);
				if (!rules.all.has(name)) out.push(finding("tla", line.n, name, "spec/tla의 .cfg에 없는 TLA+ 규칙"));
			}
	for (const name of rules.passing)
		if (name !== "TypeOK" && !named.has(name))
			out.push(finding("tla", 0, name, "통과 모델이 검사하는 규칙이 문서의 `TLA+ …` 표기에 없음"));
	return out;
}

/** 계층 규칙 표는 `check-layers.ts`의 `FORBIDDEN_LAYERS`와 행·금지 대상이 똑같아야 한다. */
export function checkLayerTable(arch: SkeletonDoc, rules: Readonly<Record<string, ReadonlySet<string>>>): Finding[] {
	const rows = tableRows(arch, LAYER_HEAD);
	if (rows === undefined)
		return [finding("layer", 0, "계층 규칙 표", "`| 계층 | import하면 안 되는 계층 |` 표가 없음")];
	const out: Finding[] = [];
	const documented = new Map<string, DocLine>();
	for (const line of rows) documented.set(ticked(cells(line.text)[0] ?? "")[0] ?? "", line);
	for (const [layer, deny] of Object.entries(rules)) {
		const line = documented.get(layer);
		if (line === undefined) {
			out.push(finding("layer", 0, layer, "FORBIDDEN_LAYERS에 있는데 계층 규칙 표에 행이 없음"));
			continue;
		}
		const listed = new Set(ticked(cells(line.text)[1] ?? ""));
		const missing = [...deny].filter((d) => !listed.has(d));
		const extra = [...listed].filter((d) => !deny.has(d));
		if (missing.length + extra.length > 0)
			out.push(
				finding(
					"layer",
					line.n,
					layer,
					`FORBIDDEN_LAYERS와 다름(표에 없음: ${missing.join(" ") || "-"}, 표에만 있음: ${extra.join(" ") || "-"})`,
				),
			);
	}
	for (const [layer, line] of documented)
		if (!(layer in rules)) out.push(finding("layer", line.n, layer, "계층 규칙 표에만 있고 FORBIDDEN_LAYERS에 없음"));
	return out;
}

/**
 * 예산표의 기계 판정 행: 지표의 지금 값은 예산 칸과 같아야 한다(여유분 없음). 늘리는 변경은 같은 변경에서 예산을 올리고,
 * 줄이는 변경은 예산을 내린다. 지표는 첫 칸의 백틱 id로 찾는다.
 */
export function checkBudgets(arch: SkeletonDoc, measured: Readonly<Record<string, number>>): Finding[] {
	const rows = tableRows(arch, BUDGET_HEAD);
	if (rows === undefined) return [finding("budget", 0, "예산표", "`| 지표 | 기준선 | 예산 |` 표가 없음")];
	const out: Finding[] = [];
	const budgetOf = (id: string): { line: DocLine; budget: number } | undefined => {
		const line = rows.find((r) => ticked(cells(r.text)[0] ?? "").includes(id));
		const digits = line === undefined ? undefined : /\d[\d,]*/.exec(cells(line.text)[2] ?? "")?.[0];
		if (line === undefined || digits === undefined) {
			out.push(
				finding("budget", line?.n ?? 0, id, line === undefined ? "예산표에 행이 없음" : "예산 칸에 숫자가 없음"),
			);
			return undefined;
		}
		return { line, budget: Number(digits.replaceAll(",", "")) };
	};
	for (const [id, now] of Object.entries(measured)) {
		const row = budgetOf(id);
		if (row === undefined || now === row.budget) continue;
		const fix =
			now > row.budget ? "줄이거나, 예산을 올리는 이유를 PR에 적고 표를 고친다" : "예산 칸을 지금 값으로 내린다";
		out.push(finding("budget", row.line.n, id, `지금 ${now}, 예산 ${row.budget}. ${fix}`));
	}
	return out;
}

const fragmentRows = (arch: SkeletonDoc): DocLine[] | undefined => tableRows(arch, FRAGMENT_HEAD);

/** 입력 계보 표에서 상한 칸이 `상한 없음`인 행 수. 표가 없으면 0. */
export const uncappedFragments = (arch: SkeletonDoc): number =>
	(fragmentRows(arch) ?? []).filter((l) => (cells(l.text)[3] ?? "").includes(NO_CAP)).length;

/**
 * 입력 계보 표의 상한 칸은 `상한 없음`·`고정 문구`이거나, 그 행 "만드는 곳" 파일 안에 `const <이름>`으로 있는 상수
 * 이름(백틱)이어야 한다. 다른 파일에만 있는 같은 이름은 인정하지 않는다.
 */
export function checkFragmentCaps(arch: SkeletonDoc, readSrc: (rel: string) => string): Finding[] {
	const rows = fragmentRows(arch);
	if (rows === undefined)
		return [finding("fragment", 0, "입력 계보 표", "`| 어디 | 조각(순서대로) | 언제 | 상한 | 만드는 곳 |` 표가 없음")];
	const out: Finding[] = [];
	for (const line of rows) {
		const row = cells(line.text);
		const cap = row[3] ?? "";
		if (cap.includes(NO_CAP) || cap.includes(FIXED_TEXT)) continue;
		const names = ticked(cap);
		if (names.length === 0) {
			out.push(
				finding(
					"fragment",
					line.n,
					row[1] ?? "",
					`상한 칸에 상수 이름, \`${NO_CAP}\`, \`${FIXED_TEXT}\` 중 하나가 없음`,
				),
			);
			continue;
		}
		const files = ticked(row[4] ?? "").filter((t) => /^src\/[\w./-]+\.ts$/.test(t));
		for (const name of names)
			if (!files.some((f) => new RegExp(`\\bconst ${name}\\b`).test(readSrc(f))))
				out.push(finding("fragment", line.n, name, "만드는 곳 파일에 `const` 선언이 없는 상한 상수"));
	}
	return out;
}

/** `src/tasks/protected-paths.ts`의 경로 글롭은 문서에 백틱으로 그대로 나와야 한다. */
export function checkProtectedZones(arch: SkeletonDoc, source: string): Finding[] {
	const named = new Set(arch.lines.flatMap((l) => ticked(l.text)));
	return [...new Set([...source.matchAll(/"((?:src|spec|scripts)\/[^"\n]+)"/g)].map((m) => m[1] ?? ""))]
		.filter((glob) => !named.has(glob))
		.map((glob) => finding("protected", 0, glob, "protected-paths.ts의 보호 경로가 문서에 없음"));
}

/** `bun run check`가 돌리는 검사 파일은 문서의 게이트 목록에 나와야 한다. */
export function checkCheckSteps(arch: SkeletonDoc, checkScript: string): Finding[] {
	const text = arch.lines.map((l) => l.text).join("\n");
	return [...new Set(checkScript.match(/(?:src\/dev|scripts)\/[\w-]+\.ts/g) ?? [])]
		.filter((step) => !text.includes(step))
		.map((step) => finding("check-step", 0, step, "bun run check의 단계가 문서에 없음"));
}

/** CLI 명령·채팅 명령·호스트 도구 이름은 이력 문서가 아닌 문서 어딘가에 한 번은 나와야 한다. */
export function checkSurfaceDocumented(docs: SkeletonDoc[], facts: SkeletonFacts, hostTools: string[]): Finding[] {
	const text = docs
		.filter((d) => !d.pathsOnly)
		.flatMap((d) => d.lines.map((l) => l.text))
		.join("\n");
	const miss = (token: string, why: string): Finding => ({ kind: "surface", doc: "docs", token, why });
	return [
		...[...facts.commands.keys()]
			.filter((cmd) => !new RegExp(`(?:jabbu-pocket|bun src/main\\.ts) ${cmd}(?![\\w-])`).test(text))
			.map((cmd) => miss(cmd, "문서 어디에도 없는 CLI 명령")),
		...[...facts.chatCommands]
			.filter((c) => !text.includes(`!${c}`))
			.map((c) => miss(`!${c}`, "문서 어디에도 없는 채팅 명령")),
		...hostTools.filter((t) => !text.includes(t)).map((t) => miss(t, "문서 어디에도 없는 호스트 도구")),
	];
}

const readText = (root: string, rel: string): string =>
	existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "";

export function checkSkeleton(docs: SkeletonDoc[], facts: SkeletonFacts): Finding[] {
	const arch = docs.find((d) => d.rel === ARCH);
	if (arch === undefined) return [];
	const pkg = JSON.parse(readText(facts.root, "package.json") || "{}") as {
		scripts?: Record<string, string>;
		dependencies?: Record<string, string>;
	};
	const checkScript = pkg.scripts?.check ?? "";
	const hostTools = [...new Set([...facts.srcText.matchAll(/\bname:\s*"(jabbu_[a-z_]+)"/g)].map((m) => m[1] ?? ""))];
	const ratio = Number(/prompt-size\.ts --fixture --max-ratio (\d*\.?\d+)/.exec(checkScript)?.[1]);
	const baseline = JSON.parse(readText(facts.root, "src/dev/prompt-size-baseline.json") || "{}") as {
		totalTokens?: number;
	};
	const promptCap = Number.isFinite(ratio) && baseline.totalTokens !== undefined;
	const layerBaseline = JSON.parse(readText(facts.root, "src/dev/layer-baseline.json") || "[]") as string[];
	const ownerDocCaps = [...readText(facts.root, "src/safety/prompt-files.ts").matchAll(OWNER_DOC_CAP)];
	const tla = readTlaRules(facts.root);
	return [
		...checkInvariantGates(arch, tla.all, new Set(Object.keys(pkg.scripts ?? {})), (rel) =>
			existsSync(join(facts.root, rel)),
		),
		...checkTlaNames(arch, tla),
		...checkFragmentCaps(arch, (rel) => readText(facts.root, rel)),
		...checkLayerTable(arch, FORBIDDEN_LAYERS),
		...checkBudgets(arch, {
			"cli-commands": facts.commands.size,
			"chat-commands": facts.chatCommands.size,
			"config-root-keys": facts.rootKeys.length,
			"host-tools": hostTools.length,
			"health-gates": facts.gates.length,
			"runtime-deps": Object.keys(pkg.dependencies ?? {}).length,
			"ungated-invariants": invariantRows(arch).filter((l) => (cells(l.text).at(-1) ?? "").includes(NO_GATE)).length,
			"uncapped-fragments": uncappedFragments(arch),
			"pending-landings": arch.lines.filter((l) => l.text.includes(PENDING)).length,
			"layer-baseline": layerBaseline.length,
			"owner-docs-kib": ownerDocCaps.reduce((sum, m) => sum + Number(m[1]), 0) / 1024,
			...(promptCap ? { "prompt-tokens": Math.floor((baseline.totalTokens ?? 0) * ratio) } : {}),
		}),
		...(promptCap
			? []
			: [
					finding(
						"budget",
						0,
						"prompt-tokens",
						"bun run check에 `prompt-size.ts --fixture --max-ratio <R>` 단계가 없음",
					),
				]),
		...checkProtectedZones(arch, readText(facts.root, "src/tasks/protected-paths.ts")),
		...checkCheckSteps(arch, checkScript),
		...checkSurfaceDocumented(docs, facts, hostTools),
	];
}
