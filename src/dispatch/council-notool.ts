// 도구 없는 협의 모델(`council.noToolModels`)용 자료 인라인·분할 검토·종합(토탈).
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, sep } from "node:path";
import { byteLength, redact } from "../redact";
import { protectedDirs } from "../safety/forbidden-paths";
import { COUNCIL_SNAPSHOT_HEADER, type CouncilCallResult, type CouncilContext, type CouncilStage } from "./council";
import { clipUtf8, clipWithin, NO_TOOL_PROMPT_MAX_BYTES, shareBudget } from "./council-budget";

/**
 * 도구 없는 모델에게 omp 기본 안내문(도구 사용법 등 약 12KB) 대신 주는 검토자 안내문. 요청 전체(시스템 + 사용자 글)에
 * 상한이 있는 모델이 있어 짧게 둔다. 두 줄로 유지한다: omp는 줄바꿈이 없는 값을 파일 경로로 먼저 읽어 본다.
 */
export const NO_TOOL_SYSTEM_PROMPT = [
	"너는 협의에 참여하는 검토자다. 도구는 없으니 받은 글만 근거로 한국어로 간결하게 답한다.",
	"받은 글로 확인할 수 없는 것은 추측하지 말고 확인할 수 없다고 적는다.",
].join("\n");
export const NO_TOOL_CHUNK_BYTES = 18_000;
export const NO_TOOL_MAX_CHUNKS = 8;
export const NO_TOOL_MAX_FILES = 16;
export const NO_TOOL_MAX_TOTAL_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const HEAD_MAX_BYTES = 3_000;
const SENSITIVE_DIR = /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.git|secrets)(?:\/|$)/i;
const SENSITIVE_NAME =
	/^\.(?:env(?:\.|$)|npmrc$|netrc$|pypirc$)|\.(?:key|pem|p12|pfx)$|(?:^|[_.-])id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|credentials|token|secret/i;

export function extractReferencedPaths(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	// 봇이 쓰는 `~/work/...` 꼴도 잡는다(펼치기는 readReferencedFiles가 homeDir로 한다).
	for (const m of text.matchAll(/(?:^|[\s("`'[,:])(~?\/[A-Za-z0-9._/+-]+)/g)) {
		const raw = m[1];
		if (raw === undefined || raw.startsWith("//")) continue;
		const idx = m.index ?? 0;
		if (idx > 0 && text.slice(Math.max(0, idx - 2), idx + 1).includes(":/")) continue;
		const clean = raw.replace(/[.,:;)]+$/, "");
		if (clean.length < 3 || !clean.slice(1).includes("/") || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

export function readReferencedFiles(
	task: string,
	secretsDir: string,
	limits: { maxFiles?: number; maxTotalBytes?: number } = {},
	homeDir: string = homedir(),
): Array<{ label: string; content: string }> {
	const maxFiles = limits.maxFiles ?? NO_TOOL_MAX_FILES;
	const maxTotalBytes = limits.maxTotalBytes ?? NO_TOOL_MAX_TOTAL_READ_BYTES;
	const protectedPaths = protectedDirs(dirname(secretsDir), homeDir);
	let secretsReal: string | undefined;
	try {
		secretsReal = realpathSync(secretsDir);
	} catch {
		secretsReal = undefined;
	}
	const out: Array<{ label: string; content: string }> = [];
	const seen = new Set<string>();
	let totalBytes = 0;
	for (const candidate of extractReferencedPaths(task)) {
		if (out.length >= maxFiles || totalBytes >= maxTotalBytes) break;
		try {
			const real = realpathSync(candidate.startsWith("~/") ? `${homeDir}${candidate.slice(1)}` : candidate);
			const blocked =
				(secretsReal !== undefined && (real === secretsReal || real.startsWith(`${secretsReal}${sep}`))) ||
				protectedPaths.some((dir) => real === dir || real.startsWith(`${dir}${sep}`)) ||
				SENSITIVE_DIR.test(real) ||
				SENSITIVE_NAME.test(basename(real));
			if (seen.has(real) || blocked) continue;
			const st = statSync(real);
			if (!st.isFile() || st.size === 0 || st.size > MAX_READ_BYTES) continue;
			if (totalBytes + st.size > maxTotalBytes) continue;
			const buf = readFileSync(real);
			if (buf.includes(0)) continue;
			seen.add(real);
			totalBytes += st.size;
			out.push({ label: candidate, content: redact(buf.toString("utf8")) });
		} catch {
			// catch-ok: 존재하지 않거나 권한 없는 경로는 건너뛴다.
		}
	}
	return out;
}

function* packUnits(units: Iterable<string>, maxBytes: number, prefix = ""): Generator<string> {
	const budget = Math.max(512, maxBytes - byteLength(prefix));
	let cur = "";
	let curBytes = 0;
	for (const unit of units) {
		const ub = byteLength(unit);
		if (ub > budget) {
			if (cur !== "") {
				yield `${prefix}${cur}`;
				cur = "";
				curBytes = 0;
			}
			let rest = unit;
			while (rest !== "") {
				const piece = clipUtf8(rest, budget);
				if (piece === "") break;
				yield `${prefix}${piece}`;
				rest = rest.slice(piece.length);
			}
			continue;
		}
		if (cur !== "" && curBytes + ub > budget) {
			yield `${prefix}${cur}`;
			cur = "";
			curBytes = 0;
		}
		cur += unit;
		curBytes += ub;
	}
	if (cur !== "") yield `${prefix}${cur}`;
}

function* linesOf(text: string): Generator<string> {
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		if (nl === -1) {
			yield text.slice(pos);
			return;
		}
		yield text.slice(pos, nl + 1);
		pos = nl + 1;
	}
}

/** Splits `text` before `prefix` only at offset 0 or right after LF (never after bare `\r`, `\u2028`, or `\u2029`). */
function* splitAtLfPrefix(text: string, prefix: string): Generator<string> {
	if (text === "") return;
	const needle = `\n${prefix}`;
	let start = 0;
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
		const next = at + 1;
		if (next > start) yield text.slice(start, next);
		start = next;
	}
	if (start < text.length) yield text.slice(start);
}

function* splitDiffSection(section: string, maxBytes: number): Generator<string> {
	if (section.length <= maxBytes && byteLength(section) <= maxBytes) {
		yield section;
		return;
	}
	const hunks = splitAtLfPrefix(section, "@@ ");
	const first = hunks.next();
	if (first.done) return;
	const header = first.value;
	const second = hunks.next();
	if (second.done || byteLength(header) >= maxBytes - 512) {
		yield* packUnits(linesOf(section), maxBytes);
		return;
	}
	const headerBytes = byteLength(header);
	const emitHunk = function* (hunk: string): Generator<string> {
		if (headerBytes + byteLength(hunk) > maxBytes) yield* packUnits(linesOf(hunk), maxBytes, header);
		else yield `${header}${hunk}`;
	};
	yield* emitHunk(second.value);
	for (const hunk of hunks) yield* emitHunk(hunk);
}

function* materialUnits(material: string, maxBytes: number): Generator<string> {
	for (const section of splitAtLfPrefix(material, "diff --git ")) {
		yield* splitDiffSection(section, maxBytes);
	}
}

/** 자료를 `diff --git` → `@@` 헝크 → 줄 경계 순으로 `maxBytes` 이하 조각으로 나눈다. */
export function splitMaterialChunks(
	material: string,
	maxBytes = NO_TOOL_CHUNK_BYTES,
	maxChunks = NO_TOOL_MAX_CHUNKS,
): { chunks: string[]; truncated: boolean } {
	if (material.length <= maxBytes && byteLength(material) <= maxBytes) return { chunks: [material], truncated: false };
	const chunks: string[] = [];
	for (const chunk of packUnits(materialUnits(material, maxBytes), maxBytes)) {
		if (chunks.length >= maxChunks) return { chunks, truncated: true };
		chunks.push(chunk);
	}
	return { chunks, truncated: false };
}

export interface NoToolCallInput {
	stage: CouncilStage;
	task: string;
	timeoutMs: number;
	secretsDir: string;
	homeDir?: string;
	context?: CouncilContext;
	runOnce: (task: string, timeoutMs: number) => Promise<CouncilCallResult>;
	chunkBytes?: number;
	maxChunks?: number;
}

/** 조각 검토 결과를 `maxBytes` 안에 잇는다. 뒤를 통째로 자르면 뒤 조각이 사라지므로 조각마다 몫을 나눈다. */
function joinParts(parts: readonly string[], maxBytes: number): { body: string; shortened: boolean } {
	const whole = parts.join("\n\n");
	if (byteLength(whole) <= maxBytes) return { body: whole, shortened: false };
	const shares = shareBudget(parts.map(byteLength), maxBytes - byteLength("\n\n") * (parts.length - 1));
	return { body: parts.map((part, i) => clipWithin(part, shares[i] ?? 0)).join("\n\n"), shortened: true };
}

/** 도구 없는 모델 호출: 1조각이면 인라인 1회, 넘치면 조각별 검토 후 종합 1회(토탈). */
export async function runNoToolCall(input: NoToolCallInput): Promise<CouncilCallResult> {
	const chunkBytes = input.chunkBytes ?? NO_TOOL_CHUNK_BYTES;
	const maxChunks = input.maxChunks ?? NO_TOOL_MAX_CHUNKS;
	if (input.stage !== "answer") return input.runOnce(clipWithin(input.task, NO_TOOL_PROMPT_MAX_BYTES), input.timeoutMs);
	const snapshotMarker = `\n\n${COUNCIL_SNAPSHOT_HEADER}`;
	const snapshotAt = input.task.indexOf(snapshotMarker);
	const questionTask = snapshotAt >= 0 ? input.task.slice(0, snapshotAt) : input.task;
	const materials = readReferencedFiles(questionTask, input.secretsDir, {}, input.homeDir);
	let baseTask = input.task;
	if (input.context !== undefined) {
		const cutIdx = baseTask.indexOf(snapshotMarker);
		const entries = Object.entries(input.context.files);
		if (entries.length > 0 && (cutIdx >= 0 || byteLength(input.context.text) > chunkBytes)) {
			if (cutIdx >= 0) baseTask = baseTask.slice(0, cutIdx);
			for (const [label, content] of entries) materials.push({ label, content: redact(content) });
		}
	}
	if (materials.length === 0) return input.runOnce(clipWithin(baseTask, NO_TOOL_PROMPT_MAX_BYTES), input.timeoutMs);
	const head = clipWithin(baseTask, HEAD_MAX_BYTES);
	const effectiveChunkBytes = Math.min(chunkBytes, Math.max(512, NO_TOOL_PROMPT_MAX_BYTES - byteLength(head) - 400));
	const combined = materials.map((m) => `### 파일: ${m.label}\n${m.content}`).join("\n\n");
	const { chunks, truncated } = splitMaterialChunks(combined, effectiveChunkBytes, maxChunks);
	if (chunks.length === 1)
		return input.runOnce(
			clipWithin(`${head}\n\n## 첨부 자료(도구 없는 모델용 인라인)\n${chunks[0]}`, NO_TOOL_PROMPT_MAX_BYTES),
			input.timeoutMs,
		);
	const started = Date.now();
	let totalCost = 0;
	let totalCalls = 0;
	const parts: string[] = [];
	const failedChunks: number[] = [];
	let lastFailure: CouncilCallResult | undefined;
	const note = truncated ? ` (전체가 커서 앞 ${chunks.length}조각만 검토)` : "";
	for (let i = 0; i < chunks.length; i += 1) {
		const left = input.timeoutMs - (Date.now() - started);
		if (left <= 1_000) {
			lastFailure = { ok: false, output: "", timedOut: true, failure: "시간 초과" };
			for (let j = i; j < chunks.length; j += 1) failedChunks.push(j + 1);
			break;
		}
		const sliceMs = Math.max(1_000, Math.floor(left / (chunks.length - i + 1)));
		const partPrompt = clipWithin(
			`${head}\n\n[분할 검토 ${i + 1}/${chunks.length}${note}] 아래 조각만 보고 핵심 발견·위험·근거를 한국어로 간결하게 정리하세요.\n\n${chunks[i]}`,
			NO_TOOL_PROMPT_MAX_BYTES,
		);
		const res = await input.runOnce(partPrompt, sliceMs);
		totalCost += res.costUsd ?? 0;
		totalCalls += res.calls ?? 0;
		if (res.ok) parts.push(`### 조각 ${i + 1}/${chunks.length}\n${res.output}`);
		else {
			failedChunks.push(i + 1);
			lastFailure = res;
		}
	}
	if (parts.length === 0)
		return {
			...(lastFailure ?? { ok: false, output: "", failure: "실행 실패" }),
			costUsd: totalCost,
			calls: totalCalls,
		};
	const failNote = failedChunks.length > 0 ? ` (일부 조각 실패·누락: ${failedChunks.join(", ")}/${chunks.length})` : "";
	const fallbackOutput = () =>
		failedChunks.length > 0 ? `[부분 검토${failNote}]\n\n${parts.join("\n\n")}` : parts.join("\n\n");
	const left = input.timeoutMs - (Date.now() - started);
	if (left <= 1_000) return { ok: true, output: fallbackOutput(), costUsd: totalCost, calls: totalCalls };
	const synthHeader = `${head}\n\n아래는 자료를 ${chunks.length}개 조각으로 나눠 검토한 결과입니다${note}${failNote}. 중복을 합치고 쟁점을 정리해 최종 독립 답변 하나를 한국어로 간결하게 작성하세요.\n\n`;
	const { body, shortened } = joinParts(parts, Math.max(512, NO_TOOL_PROMPT_MAX_BYTES - byteLength(synthHeader)));
	const synth = await input.runOnce(clipWithin(`${synthHeader}${body}`, NO_TOOL_PROMPT_MAX_BYTES), left);
	totalCost += synth.costUsd ?? 0;
	totalCalls += synth.calls ?? 0;
	if (!synth.ok) return { ok: true, output: fallbackOutput(), costUsd: totalCost, calls: totalCalls };
	const output = shortened ? `${synth.output}\n\n(입력 상한 때문에 조각 검토 결과를 줄여서 종합함)` : synth.output;
	return { ...synth, output, costUsd: totalCost, calls: totalCalls };
}
