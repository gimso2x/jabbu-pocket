// 대화 세션 하나의 첫 호출에 jabbu가 더하는 프롬프트 덩어리를 픽스처 홈으로 결정적으로 잰다.
// 표 출력·기준값 비교는 `src/dev/prompt-size.ts`가 맡는다(dev 계층은 런타임 계층을 import하지 못한다).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRecallBlock } from "../src/core/recall";
import type { Logger } from "../src/log";
import { buildHostTools } from "../src/safety/host-tools";
import { OWNER_NOTES_MAX_BYTES, ownerDocsPrompt, type PersonaFiles } from "../src/safety/prompt-files";
import { FLOORS_DYNAMIC_HEADING, JABBU_BUN, JABBU_MAIN, spawnSystemPrompt } from "../src/safety/prompt";
import type { RecallCandidate } from "../src/store/db-rows";

export interface Chunk {
	name: string;
	/**
	 * `jabbu`: text jabbu's code writes or caps, counted in the sum this TASK reduces. `fixed`: owner documents and tool
	 * schemas, which this TASK must not change. `external`: inserted by an omp extension or the omp host. The last two
	 * are listed in the table but not summed.
	 */
	scope: "jabbu" | "fixed" | "external";
	chars: number;
	bytes: number;
	tokens: number;
}

/** Fixed bytes of the fixture owner docs: the sizes of a real install (2026-12 measurement), content is filler. */
const FIXTURE_DOC_BYTES = { soul: 2798, owner: 11137, persona: 6985, contextMap: 3000 } as const;
const ORIGIN = "discord/dm/200000000000000001";
const SECRETS = "/tmp/jabbu-fixture-home/secrets";

/**
 * Token estimate without a tokenizer: Hangul syllables count 1, ASCII letters and digits 0.27 (about four per token),
 * other visible characters 0.6 (punctuation, symbols, JSON), whitespace 0.15. A fixed approximation: it ranks and
 * compares chunks, it does not predict a provider's exact count.
 */
export function estimateTokens(text: string): number {
	let tokens = 0;
	for (const ch of text) {
		if (/\s/.test(ch)) tokens += 0.15;
		else if (/[가-힣]/.test(ch)) tokens += 1;
		else if (/[A-Za-z0-9]/.test(ch)) tokens += 0.27;
		else tokens += 0.6;
	}
	return Math.round(tokens);
}

const chunk = (name: string, text: string, scope: Chunk["scope"]): Chunk => ({
	name,
	scope,
	chars: text.length,
	bytes: Buffer.byteLength(text),
	tokens: estimateTokens(text),
});

/** Deterministic Korean filler of about `bytes` bytes, one short sentence per line. */
function filler(label: string, bytes: number): string {
	const lines: string[] = [];
	let size = 0;
	for (let i = 1; size < bytes; i++) {
		const line = `- ${label} 항목 ${i}: 오너는 짧고 분명한 답을 선호하고 근거는 명령과 결과로 확인한다. abc/${i}`;
		lines.push(line);
		size += Buffer.byteLength(line) + 1;
	}
	return `${lines.join("\n")}\n`;
}

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet } as unknown as Logger;

/** Four recalled past rows at the per-item size the recall block allows. */
function fixtureRecall(): string {
	const candidates: RecallCandidate[] = [0, 1, 2, 3].map((i) => ({
		kind: i % 2 === 0 ? "inbound" : "delivery",
		originKey: ORIGIN,
		threadRef: `discord:200000000000000001:t${i}`,
		createdAt: Date.UTC(2026, 11, 1, 3, i),
		text: filler(`회상 ${i} 배포 점검`, 700),
		opRef: null,
	}));
	const result = buildRecallBlock({
		text: "저번에 말한 배포 점검 항목",
		candidates: () => candidates,
		freshSession: true,
		channel: "discord:200000000000000001",
		timezone: "Asia/Seoul",
	});
	return result.block ?? "";
}

/** The schemas of the host tools a chat session registers (name, description, parameters as the model sees them). */
function fixtureToolSchemas(dir: string): string {
	const tools = buildHostTools({
		originKey: ORIGIN,
		channels: {} as never,
		broker: {} as never,
		log: quiet,
		homeDir: dir,
		workspaceDir: join(dir, "workspace"),
		ompExecutable: "omp",
	});
	return JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })));
}

/** Every chunk of the fixture conversation's first call, in table order. */
export function measureFixture(): Chunk[] {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-"));
	try {
		const workspace = join(dir, "workspace");
		mkdirSync(workspace, { recursive: true });
		const doc = (file: string, label: string, bytes: number): string => {
			const path = join(workspace, file);
			writeFileSync(path, filler(label, bytes));
			return path;
		};
		const files: PersonaFiles = {
			soul: doc("soul.md", "정체성", FIXTURE_DOC_BYTES.soul),
			owner: doc("owner.md", "오너 관찰", Math.min(FIXTURE_DOC_BYTES.owner, OWNER_NOTES_MAX_BYTES)),
			persona: doc("persona.md", "페르소나", FIXTURE_DOC_BYTES.persona),
			contextMap: doc("context-map.md", "컨텍스트맵", FIXTURE_DOC_BYTES.contextMap),
			secrets: { secretsDir: join(dir, "secrets"), configFile: join(dir, "config.json") },
		};
		const surface = {
			timezone: { name: "Asia/Seoul", offset: "+09:00" },
			peers: [{ name: "서팍", mention: "<@5>" }],
			inlineChannel: true,
		};
		// The bun and checkout paths differ per machine; fixed stand-ins keep the sizes the same everywhere.
		const raw = spawnSystemPrompt({
			secretsDir: SECRETS,
			originKey: ORIGIN,
			sessionDir: join(dir, "sessions", "e1"),
			files,
			herdr: true,
			ownerDialogs: true,
			surface,
			now: 0,
			log: quiet,
		});
		const spawned = raw.replaceAll(JABBU_MAIN, "/opt/jabbu/src/main.ts").replaceAll(JABBU_BUN, "/usr/local/bin/bun");
		const only = (pick: keyof PersonaFiles): string =>
			ownerDocsPrompt(ORIGIN, { [pick]: files[pick], secrets: files.secrets }, undefined) ?? "";
		const owner = ownerDocsPrompt(ORIGIN, files, undefined) ?? "";
		const dynamicAt = spawned.lastIndexOf(FLOORS_DYNAMIC_HEADING);
		const dynamic = dynamicAt === -1 ? "" : spawned.slice(dynamicAt);
		const staticText = spawned.slice(0, spawned.length - owner.length - dynamic.length);
		return [
			chunk("정적 바닥글", staticText, "jabbu"),
			chunk("soul", only("soul"), "fixed"),
			chunk("owner", only("owner"), "fixed"),
			chunk("컨텍스트맵", only("contextMap"), "fixed"),
			chunk("persona", only("persona"), "fixed"),
			chunk("동적 바닥글", dynamic, "jabbu"),
			chunk("회상 블록", fixtureRecall(), "jabbu"),
			chunk("도구 스키마", fixtureToolSchemas(dir), "fixed"),
			{ name: "세컨브레인 블록(omp 확장)", scope: "external", chars: 0, bytes: 0, tokens: 0 },
			{ name: "<memories>(omp 확장)", scope: "external", chars: 0, bytes: 0, tokens: 0 },
		];
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
