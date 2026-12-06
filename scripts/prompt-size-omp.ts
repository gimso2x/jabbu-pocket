// 3단계: 진짜 `omp --mode rpc`를 가짜 모델(토큰 0, 네트워크 없음)에 붙여 첫 요청 한 번을 받고 조각별 바이트를 잰다.
// 표 출력은 `src/dev/prompt-size.ts --omp`가 맡는다.
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { createOmpMockEnv, MOCK_MODEL } from "../test/helpers/omp-mock-env";
import { type MockRequestSizes, startMockLlm, textOf } from "../test/helpers/mock-llm";
import { fixtureAppendix, fixtureDmHostTools } from "./prompt-size-measure";

const PROBE = "PROMPT-SIZE-PROBE";
const DEADLINE_MS = 60_000;
/** What an installed agent dir contributes to the system prompt and tool list; copied, never linked, so omp cannot write back. */
const INSTALL_ENTRIES = ["config.yml", "RULES.md", "AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md", "skills", "rules", "extensions"];

export type Owner = "omp" | "설치본" | "jabbu";
export interface OmpRow {
	name: string;
	bytes: number;
	tokens: number;
	owner: Owner;
}

/** One probe's first request, cut into the parts the table needs. */
export interface Probe {
	system: string;
	tools: Record<string, number>;
	userBytes: number;
}

/** Position and length of `appendix` inside `system`; omp may trim it, so the head alone also counts. */
export function appendixSpan(system: string, appendix: string): { at: number; length: number } | undefined {
	const whole = system.indexOf(appendix.trim());
	if (whole !== -1) return { at: whole, length: Buffer.byteLength(appendix.trim()) };
	const head = appendix.trim().slice(0, 80);
	const at = head === "" ? -1 : system.indexOf(head);
	return at === -1 ? undefined : { at, length: Buffer.byteLength(system.slice(at)) };
}

/** Tokens per byte of the mostly English, JSON-heavy text omp sends: a fixed approximation like `estimateTokens`. */
const TOKENS_PER_BYTE = 0.33;

const rowOf = (name: string, bytes: number, owner: Owner): OmpRow => ({
	name,
	bytes,
	tokens: Math.round(bytes * TOKENS_PER_BYTE),
	owner,
});

/**
 * omp share = the empty agent dir's system prompt minus the jabbu appendix. Installed share = what the installed
 * dir's system prompt adds over that. Tools: those the host registered are jabbu's, those only the installed dir's
 * run offers are the install's, the rest are omp's.
 */
export function splitProbes(empty: Probe, installed: Probe | undefined, appendix: string, hostTools: readonly string[]): OmpRow[] {
	const jabbu = appendixSpan(empty.system, appendix)?.length ?? 0;
	const ompShare = Math.max(0, Buffer.byteLength(empty.system) - jabbu);
	const installedShare =
		installed === undefined ? 0 : Math.max(0, Buffer.byteLength(installed.system) - jabbu - ompShare);
	const base = installed ?? empty;
	const tools = Object.entries(base.tools).map(([name, bytes]): OmpRow => {
		const owner: Owner = hostTools.includes(name) ? "jabbu" : name in empty.tools ? "omp" : "설치본";
		return rowOf(`도구 정의: ${name}`, bytes, owner);
	});
	return [
		rowOf("시스템 프롬프트: omp 기본", ompShare, "omp"),
		...(installed === undefined ? [] : [rowOf("시스템 프롬프트: 스킬 목록·규칙 파일·확장 블록", installedShare, "설치본")]),
		rowOf("시스템 프롬프트: jabbu 바닥글", jabbu, "jabbu"),
		...tools,
		rowOf("첫 메시지(사용자 글 전체)", base.userBytes, "omp"),
	];
}

function sizeOfProbe(sizes: MockRequestSizes): Probe {
	return { system: sizes.system, tools: sizes.tools, userBytes: sizes.user };
}

/** Starts a real omp child against a fresh mock model, sends one prompt, and returns its first request's parts. */
export async function probeOmp(options: { ompExecutable: string; appendix: string; agentDir?: string; overlay?: string }): Promise<Probe> {
	const llm = startMockLlm();
	const env = createOmpMockEnv(llm.baseUrl);
	const scratch = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-omp-"));
	const driver = new RpcOmpDriver({
		ompExecutable: options.ompExecutable,
		cwd: env.workspace,
		sessionDir: join(env.sessionsRoot, "e1"),
		provider: MOCK_MODEL.slice(0, MOCK_MODEL.indexOf("/")),
		model: MOCK_MODEL.slice(MOCK_MODEL.indexOf("/") + 1),
		env: env.env,
		extraArgs: ["--append-system-prompt", options.appendix],
		hostTools: fixtureDmHostTools(scratch),
		...(options.overlay === undefined ? {} : { overlayConfig: options.overlay }),
	});
	try {
		for (const entry of INSTALL_ENTRIES) {
			const from = options.agentDir === undefined ? undefined : join(options.agentDir, entry);
			if (from !== undefined && existsSync(from)) cpSync(from, join(env.agentDir, entry), { recursive: true });
		}
		const done = Promise.withResolvers<void>();
		driver.onFinal(() => done.resolve());
		await driver.start();
		await driver.prompt(PROBE);
		const timer = setTimeout(() => done.reject(new Error(`omp did not answer within ${DEADLINE_MS} ms`)), DEADLINE_MS);
		await done.promise.finally(() => clearTimeout(timer));
		const request = llm.requests.find((r) => r.messages.some((m) => m.role === "user" && textOf(m.content).includes(PROBE)));
		if (request === undefined) throw new Error("the mock model never saw the probe prompt");
		return sizeOfProbe(request.sizes);
	} finally {
		await driver.stop();
		await llm.close();
		env.close();
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** The 3단계 rows. Without `agentDir` only the empty agent dir runs; with it the install's share is split out too. */
export async function measureOmp(options: { ompExecutable: string; agentDir?: string; overlay?: string }): Promise<OmpRow[]> {
	const appendix = fixtureAppendix();
	const scratch = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-omp-"));
	try {
		const hostTools = fixtureDmHostTools(scratch).map((t) => t.name);
		const common = { ompExecutable: options.ompExecutable, appendix, ...(options.overlay === undefined ? {} : { overlay: options.overlay }) };
		const empty = await probeOmp(common);
		const installed = options.agentDir === undefined ? undefined : await probeOmp({ ...common, agentDir: options.agentDir });
		return splitProbes(empty, installed, appendix, hostTools);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function ompTable(rows: readonly OmpRow[]): string {
	return [
		`토큰은 바이트 × ${TOKENS_PER_BYTE}의 추정이다(가짜 모델이 받은 요청 본문의 크기).`,
		"| 조각 | 바이트 | 추정 토큰 | 누구 몫 |",
		"|---|---:|---:|---|",
		...rows.map((r) => `| ${r.name} | ${r.bytes} | ${r.tokens} | ${r.owner} |`),
	].join("\n");
}
