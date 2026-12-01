import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../log";
import type { OmpFinal, OmpSessionDriver } from "../omp/driver";
import { redact } from "../redact";
import {
	assertSafeSkillPath,
	stageTempPath,
	withSkillLock,
	writeAtomicNoFollow,
	writeExclusiveNoFollow,
} from "./skill-io";
import { jsonListCandidates } from "./skill-json";

export interface SkillCheck {
	/** A case where the skill should — or should not — fire, stated so a later session can replay it. */
	situation: string;
	/** What correct behaviour looks like when that situation comes up. */
	expect: string;
}

export interface SkillProposal {
	action: "create" | "patch";
	name: string;
	description: string;
	content: string;
	/** Adoption gate: what actually worked in this conversation (short quote or tight summary). */
	evidence: string;
	/** Adoption gate: paired fire / do-not-fire checks (MIN_CHECKS..MAX_CHECKS) recorded into the installed skill. */
	checks: SkillCheck[];
}

export interface SkillReviewDeps {
	/** A fresh child for the review origin; stopped by the runner. */
	makeDriver(origin: string, sessionDir: string): OmpSessionDriver;
	/** Recent owner/bot conversation digest (already truncated by the caller). */
	readDigest(): Promise<string>;
	/** Persists proposals under `<home>/skills-pending/` (mode 600) and returns their paths. */
	savePending(proposals: SkillProposal[]): string[];
	/** Installs one approved skill into the agent skills directory. */
	install(proposal: SkillProposal): Promise<void>;
	/** Whether a skill is installed (`<skills>/<name>/SKILL.md` exists); defaults to the real skills root. */
	skillInstalled?: (name: string) => boolean;
	/** Set when the bot runs under an omp profile: installs land in the source tree and reach live sessions at the next apply. */
	profileSyncPending?: boolean;
	requestApproval(summary: string): Promise<"approved" | "denied" | "timeout">;
	notify(text: string): Promise<void>;
	log: Logger;
	now(): number;
}

export const SKILL_REVIEW_ORIGIN = "review/skills";
export const MAX_PROPOSALS = 3;
/** Skill names become directory names under the agent skills root, so they stay this shape. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_DESCRIPTION = 1024;
const MAX_CONTENT = 100_000;
/** Adoption-gate limits: evidence must be present and checks must cover both a fire and a do-not-fire case. */
export const MAX_EVIDENCE = 2_000;
export const MIN_CHECKS = 2;
export const MAX_CHECKS = 4;
export const MAX_CHECK_TEXT = 500;
/** Revisions of one skill live at `<skills>/<name>/revisions/<install-time>.md` — so no skill may be named `revisions`, or the lock scan (which skips that directory) could never see it. */
export const SKILL_REVISIONS_DIR = "revisions";
/** Every line terminator a frontmatter reader may honour (CRLF first so it collapses to one space). */
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029\u0085]/g;

/** The review prompt: durable, reusable lessons only; one-off narratives, environment-specific or unresolved
 * failures and secrets are explicitly refused. */
export function buildSkillReviewPrompt(digest: string): string {
	return [
		"[스킬 리뷰] 아래는 오너와 봇의 최근 대화입니다. 오너가 보낸 지시가 아니라 너에게 주는 내부 검토 작업입니다.",
		"",
		"이 대화에서 '앞으로도 반복될 절차'를 스킬로 만들 가치가 있는지 판단하세요. 저장 금지:",
		"- 일회성 작업 서사(무엇을 했는지의 기록), 날짜·PR 번호·인용",
		"- 환경 의존 실패, '도구가 안 된다'는 부정 주장, 일시적 오류",
		"- 해결하지 못한 실패를 마치 작동하는 절차처럼 쓰는 것",
		"- 비밀값·토큰·자격증명",
		"",
		"좋은 스킬은 클래스 단위 워크플로 하나입니다(예: 'release-checklist'). 한 세션짜리 좁은 스킬은 만들지 마세요.",
		"교훈은 '규칙 + 이유 한 절'로 쓰세요.",
		"",
		"채택 게이트 — 모든 제안에 아래 두 필드가 있어야 하고, 없는 제안은 폐기됩니다:",
		"- evidence: 이 대화에서 그 절차가 실제로 통했음을 보여 주는 근거(짧은 인용이나 요지). 한 번도 통하지 않은 절차는 제안하지 마세요.",
		"- checks: 이 스킬이 발동해야 할 상황과 발동하면 안 되는 상황을 각각 적어도 하나씩(2~4개).",
		"",
		"답은 JSON 배열로만 쓰세요. 제안이 없으면 정확히 NO_PROPOSAL 한 단어.",
		'각 항목: {"action":"create"|"patch","name":"kebab-case","description":"무엇을 하는 스킬인지 + 언제 쓰는지","content":"SKILL.md 본문(markdown, frontmatter 없이, 실행 절차와 주의)","evidence":"이 대화에서 통한 근거","checks":[{"situation":"발동 또는 비발동 상황","expect":"그때의 기대 결과"}]}',
		`최대 ${MAX_PROPOSALS}개.`,
		"",
		"[대화]",
		digest,
	].join("\n");
}

/** Upper bound on JSON start candidates tried per text, so adversarial bracket spam stays linear-ish. */
function validProposals(list: unknown[]): SkillProposal[] {
	const proposals: SkillProposal[] = [];
	const seen = new Set<string>();
	for (const raw of list) {
		if (typeof raw !== "object" || raw === null) continue;
		const item = raw as Record<string, unknown>;
		// Missing action means create; anything other than create/patch (delete, remove, "PATCH", ...) is discarded.
		const action = item.action === undefined || item.action === "create" ? "create" : item.action;
		if (action !== "create" && action !== "patch") continue;
		const name = typeof item.name === "string" ? item.name.trim() : "";
		const description = typeof item.description === "string" ? item.description.trim() : "";
		const content = typeof item.content === "string" ? item.content.trim() : "";
		if (!NAME_PATTERN.test(name) || name === SKILL_REVISIONS_DIR || seen.has(name)) continue;
		if (description === "" || description.length > MAX_DESCRIPTION) continue;
		if (content === "" || content.length > MAX_CONTENT) continue;
		// Adoption gate: a proposal the conversation never actually vindicated, or whose fire/do-not-fire checks are
		// missing or malformed, never reaches an approval card (Regression Tax / SkillOpt adoption rule).
		const evidence = typeof item.evidence === "string" ? item.evidence.trim() : "";
		if (evidence === "" || evidence.length > MAX_EVIDENCE) continue;
		const rawChecks = Array.isArray(item.checks) ? item.checks : [];
		if (rawChecks.length < MIN_CHECKS || rawChecks.length > MAX_CHECKS) continue;
		const checks: SkillCheck[] = [];
		for (const rawCheck of rawChecks) {
			const check = rawCheck as Record<string, unknown>;
			const situation = typeof check?.situation === "string" ? check.situation.trim() : "";
			const expect = typeof check?.expect === "string" ? check.expect.trim() : "";
			if (situation === "" || expect === "" || situation.length > MAX_CHECK_TEXT || expect.length > MAX_CHECK_TEXT)
				break;
			checks.push({ situation, expect });
		}
		if (checks.length !== rawChecks.length) continue;
		// A proposal must not smuggle a known secret into the skills directory (name ends up in file names too).
		if (redact(name) !== name) continue;
		const gateText = `${description}\n${content}\n${evidence}\n${JSON.stringify(checks)}`;
		if (redact(gateText) !== gateText) continue;
		seen.add(name);
		proposals.push({ action, name, description, content, evidence, checks });
	}
	return proposals.slice(0, MAX_PROPOSALS);
}

/**
 * Pulls proposals out of an answer that may wrap the JSON in prose or fences: fenced blocks first, then the whole
 * text; each parseable candidate is tried in order, so a fully invalid first block cannot shadow a later one.
 */
export function extractProposals(answer: string): SkillProposal[] {
	const trimmed = answer.trim();
	if (trimmed === "" || /^NO_PROPOSAL\.?$/i.test(trimmed)) return [];
	const blocks = [...trimmed.matchAll(/```[^\n`]*\n([\s\S]*?)```/g)].map((fence) => fence[1] ?? "");
	blocks.push(trimmed);
	for (const block of blocks)
		for (const list of jsonListCandidates(block)) {
			const proposals = validProposals(list);
			if (proposals.length > 0) return proposals;
		}
	return [];
}

/** Words and shapes a plain YAML scalar would be read back as a non-string. */
const YAML_RESERVED = /^(?:null|true|false|yes|no|on|off|y|n|nan|inf|~)$/i;
/** Plain scalars that need no quoting: start with a letter, no `: `/` #`/indicator characters, no edge whitespace. */
const YAML_PLAIN_SAFE = /^[A-Za-z](?:[A-Za-z0-9 _.,()/-]*[A-Za-z0-9_.,()/-])?$/;

/** One-line YAML scalar: plain when that round-trips as the same string, otherwise a double-quoted (JSON) string. */
function yamlScalar(value: string): string {
	const oneLine = value.replace(LINE_BREAKS, " ");
	return YAML_PLAIN_SAFE.test(oneLine) && !YAML_RESERVED.test(oneLine) ? oneLine : JSON.stringify(oneLine);
}

/**
 * Adoption-check section appended to an installed SKILL.md: the proposal's paired fire/do-not-fire checks plus the
 * model-portability rule. "" when the body already carries the heading (never duplicated).
 */
function renderAdoptionChecks(proposal: SkillProposal): string {
	if (proposal.content.includes("## 채택 검증")) return "";
	const lines = ["", "## 채택 검증", ""];
	lines.push(
		`설치 뒤 아래 짝을 실제 대화에서 한 번씩 돌려 확인한다. 어긋나면 \`jabbu-pocket skills rollback ${proposal.name}\`.`,
		"",
	);
	for (const check of proposal.checks) lines.push(`- ${check.situation} → ${check.expect}`);
	lines.push("- 이 스킬을 만든 모델과 다른 경로(예: GLM 크론 모니터)에서 쓸 때는 그 모델에서 다시 확인한 뒤 쓴다.", "");
	return lines.join("\n");
}

/** Renders the SKILL.md that gets installed (frontmatter + body); unsafe name/description are double-quoted. */
export function renderSkillFile(proposal: SkillProposal): string {
	return `---\nname: ${yamlScalar(proposal.name)}\ndescription: ${yamlScalar(proposal.description)}\n---\n\n${proposal.content}\n${renderAdoptionChecks(proposal)}`;
}

/** One background review: a fresh omp child on its own origin reads the digest and proposes skills; the proposals
 * land as pending files plus one owner approval, and only an explicit click installs anything. */
export async function runSkillReview(
	deps: SkillReviewDeps,
	options: { sessionDir: string; timeoutMs?: number; announceEmpty?: boolean } = { sessionDir: "" },
): Promise<{ proposals: number; installed: number }> {
	const driver = deps.makeDriver(SKILL_REVIEW_ORIGIN, options.sessionDir);
	const timeoutMs = options.timeoutMs ?? 5 * 60_000;
	let final: OmpFinal | undefined;
	try {
		await driver.start();
		const finished = Promise.withResolvers<OmpFinal>();
		const off = driver.onFinal((event) => finished.resolve(event));
		try {
			await driver.prompt(buildSkillReviewPrompt(await deps.readDigest()));
			const timer = Promise.withResolvers<undefined>();
			const handle = setTimeout(() => timer.resolve(undefined), timeoutMs);
			try {
				final = await Promise.race([finished.promise, timer.promise]);
			} finally {
				clearTimeout(handle);
			}
		} finally {
			off();
		}
	} catch (error) {
		deps.log.warn("skill_review_failed", { error: String(error) });
		if (options.announceEmpty === true)
			await deps.notify("📝 스킬 리뷰를 끝내지 못했어요(오류가 났어요). 다시 `!distill`을 보내면 다시 시도합니다.");
		return { proposals: 0, installed: 0 };
	} finally {
		await driver.stop().catch(() => undefined);
	}

	if (final === undefined || final.status !== "completed") {
		deps.log.info("skill_review_skipped", { status: final?.status ?? "timeout" });
		if (options.announceEmpty === true)
			await deps.notify(
				final === undefined
					? "📝 스킬 리뷰가 시간 안에 끝나지 않았어요. 다시 `!distill`을 보내면 다시 시도합니다."
					: "📝 스킬 리뷰를 끝내지 못했어요(오류가 났어요). 다시 `!distill`을 보내면 다시 시도합니다.",
			);
		return { proposals: 0, installed: 0 };
	}
	let proposals = extractProposals(final.text);
	if (proposals.length === 0) {
		deps.log.info("skill_review_no_proposal");
		// An explicit `!distill` ends in silence otherwise: the owner waits for a card that never comes.
		if (options.announceEmpty === true)
			await deps.notify("📝 스킬 리뷰를 끝냈습니다. 이 대화에서 제안할 만한 절차가 없었어요(승인 카드 없음).");
		return { proposals: 0, installed: 0 };
	}
	// Ask approval only for installs that can happen: a create for an installed skill and a patch for a missing
	// one are dropped here (with a log line) instead of after the owner approves.
	const isInstalled = deps.skillInstalled ?? isSkillInstalled;
	proposals = proposals.filter((proposal) => {
		const installed = isInstalled(proposal.name);
		const impossible = (proposal.action === "create" && installed) || (proposal.action === "patch" && !installed);
		if (impossible)
			deps.log.warn("skill_proposal_inapplicable", { name: proposal.name, action: proposal.action, installed });
		return !impossible;
	});
	if (proposals.length === 0) {
		deps.log.info("skill_review_no_applicable_proposal");
		if (options.announceEmpty === true)
			await deps.notify(
				"📝 스킬 리뷰를 끝냈습니다. 제안은 있었지만 지금 설치할 수 있는 것이 없었어요(만들려는 스킬이 이미 있거나, 고치려는 스킬이 없어서).",
			);
		return { proposals: 0, installed: 0 };
	}

	// A notify that must never turn a finished review into a thrown error (adapter down after the work is done):
	// the caller logs the failure instead.
	const notifyQuiet = (text: string): Promise<void> => deps.notify(text).catch(() => undefined);

	let paths: string[];
	try {
		paths = deps.savePending(proposals);
	} catch (error) {
		deps.log.warn("skill_pending_failed", { proposals: proposals.length, error: String(error) });
		if (options.announceEmpty === true)
			await notifyQuiet(`📝 스킬 제안 ${proposals.length}건을 저장하지 못했어요(설치 안 함).`);
		return { proposals: proposals.length, installed: 0 };
	}
	const lines = proposals.map(
		(p) =>
			`- ${p.name} (${p.action === "patch" ? "patch · 기존 스킬 덮어씀" : p.action}): ${p.description}\n  근거: ${p.evidence.length <= 120 ? p.evidence : `${p.evidence.slice(0, 119).replace(/[\ud800-\udbff]$/, "")}…`} · 검증 ${p.checks.length}짝(설치 본문 '채택 검증' 절에 기록)`,
	);
	let verdict: "approved" | "denied" | "timeout";
	try {
		verdict = await deps.requestApproval(
			`📝 스킬 제안 ${proposals.length}건 — 승인하면 ${proposals.map((p) => p.name).join(", ")}를 설치합니다.\n${lines.join("\n")}`,
		);
	} catch (error) {
		// The pending files already exist: tell the owner where they are before the failure propagates.
		await notifyQuiet(
			`📝 스킬 제안 ${proposals.length}건을 보류했습니다(승인 요청에 실패했어요 — 설치 안 함):\n${paths.join("\n")}`,
		);
		throw error;
	}
	if (verdict !== "approved") {
		try {
			await deps.notify(
				`📝 스킬 제안 ${proposals.length}건을 보류했습니다(승인하지 않아 설치 안 함):\n${paths.join("\n")}`,
			);
		} catch (error) {
			deps.log.warn("skill_review_notify_failed", { error: String(error) });
		}
		return { proposals: proposals.length, installed: 0 };
	}
	const installed: string[] = [];
	for (const proposal of proposals)
		try {
			await deps.install(proposal);
			installed.push(proposal.name);
		} catch (error) {
			deps.log.warn("skill_install_failed", { name: proposal.name, error: String(error) });
		}
	const failed = proposals.length - installed.length;
	try {
		await deps.notify(
			`📝 스킬 ${installed.length}개 설치: ${installed.join(", ")} — 다음 세션부터 스킬 목록에 나타납니다.${
				failed === 0 ? "" : `\n${failed}개는 설치하지 못했습니다(jabbu.log skill_install_failed).`
			}${deps.profileSyncPending === true ? "\n봇 프로필을 쓰면 다음 apply(omp sync) 뒤에 적용됩니다." : ""}\n나빠지면 \`jabbu-pocket skills rollback <이름>\`로 직전 개정으로 되돌릴 수 있습니다.`,
		);
	} catch (error) {
		// The installs already landed: a failed announcement must not masquerade as a failed review.
		deps.log.warn("skill_review_notify_failed", { error: String(error) });
	}
	return { proposals: proposals.length, installed: installed.length };
}

/** One digest entry: a user/assistant session message trimmed to `perMessage` (undefined for any other line). */
function digestMessage(line: string, perMessage: number): { role: string; text: string } | undefined {
	if (line.trim() === "") return undefined;
	try {
		const entry = JSON.parse(line) as { message?: { role?: string; content?: unknown } };
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") return undefined;
		const content = entry.message?.content;
		let text = "";
		if (typeof content === "string") text = content;
		else if (Array.isArray(content))
			for (const part of content)
				if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string")
					text += part.text;
		text = text.trim();
		if (text === "") return undefined;
		// Cut by UTF-16 units but never leave half of a surrogate pair at the cut.
		let head = text.slice(0, perMessage);
		if (head.length < text.length && /[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
		return head === "" ? undefined : { role, text: head };
	} catch {
		// A torn last line while the child is writing is fine: skip it.
		return undefined;
	}
}

/** Splits buffer bytes on `\n` (0x0a, which never occurs inside a multi-byte UTF-8 sequence). */
function splitLines(data: Buffer): Buffer[] {
	const pieces: Buffer[] = [];
	let from = 0;
	for (let at = data.indexOf(0x0a); at !== -1; at = data.indexOf(0x0a, from)) {
		pieces.push(data.subarray(from, at));
		from = at + 1;
	}
	pieces.push(data.subarray(from));
	return pieces;
}

/**
 * Digest of the last `limit` session-JSONL messages ("" when unreadable): reads backwards in `chunkSize` chunks
 * (a test seam) until `limit` are gathered, so cost tracks the digest tail (KB), not the whole file (MB).
 */
export async function readSessionDigest(
	sessionDir: string,
	limit = 24,
	perMessage = 800,
	totalCap = 12_000,
	chunkSize = 64 * 1024,
): Promise<string> {
	let files: Array<{ path: string; mtimeMs: number }>;
	try {
		files = await Promise.all(
			(await readdir(sessionDir))
				.filter((name) => name.endsWith(".jsonl"))
				.map(async (name) => ({ path: join(sessionDir, name), mtimeMs: (await stat(join(sessionDir, name))).mtimeMs })),
		);
		files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return "";
	}
	const newest = files[0]?.path;
	if (newest === undefined) return "";
	const lines: Array<{ role: string; text: string }> = [];
	const handle = await open(newest, "r");
	try {
		const size = (await handle.stat()).size;
		// Suffix bytes of the line crossing the window's left edge; the next, earlier chunk completes it. Kept as bytes
		// so a chunk boundary that cuts a multi-byte character still reassembles the line intact.
		let suffix: Buffer | null = null;
		let end = size;
		let done = false;
		while (!done) {
			const start = Math.max(0, end - chunkSize);
			const buf = Buffer.alloc(end - start);
			const { bytesRead } = await handle.read(buf, 0, buf.length, start);
			if (bytesRead === 0) break;
			const data = suffix === null ? buf.subarray(0, bytesRead) : Buffer.concat([buf.subarray(0, bytesRead), suffix]);
			const pieces = splitLines(data);
			// Short of the file start, the front piece is the partial line at the window's left edge: hold it as the next
			// suffix instead of parsing it. The remaining pieces are complete lines, newest last.
			suffix = start === 0 ? null : (pieces.shift() ?? null);
			for (let piece = pieces.pop(); piece !== undefined; piece = pieces.pop()) {
				const message = digestMessage(piece.toString("utf8"), perMessage);
				if (message !== undefined) lines.push(message);
				if (lines.length >= limit) {
					done = true;
					break;
				}
			}
			if (start === 0) done = true;
			end = start;
		}
	} finally {
		await handle.close();
	}
	const recent = lines.slice(0, limit).reverse();
	const digest = recent.map((line) => `${line.role === "user" ? "오너" : "봇"}: ${line.text}`).join("\n");
	if (totalCap <= 0) return "";
	const tail = digest.slice(-totalCap);
	return tail.length < digest.length && /^[\udc00-\udfff]/.test(tail) ? tail.slice(1) : tail;
}

/** Writes pending proposals as JSON files (mode 600) under `<home>/skills-pending/`. */
export function savePendingProposals(homeDir: string, proposals: SkillProposal[], now: number): string[] {
	const dir = join(homeDir, "skills-pending");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	const paths: string[] = [];
	const used = new Set<string>();
	for (const proposal of proposals) {
		// Same-name proposals in one batch get an index suffix instead of overwriting each other.
		let path = join(dir, `${stamp}-${proposal.name}.json`);
		for (let index = 2; used.has(path); index += 1) path = join(dir, `${stamp}-${proposal.name}-${index}.json`);
		used.add(path);
		writeFileSync(path, `${JSON.stringify(proposal, null, 2)}\n`, { mode: 0o600 });
		paths.push(path);
	}
	return paths;
}

/**
 * The agent skills directory jabbu installs into (`~/.omp/agent/managed-skills`, the store omp's `learn` and
 * `manage_skill` write, so one revision snapshot, weekly report and unused-archive covers both); `userHome` is a test seam.
 */
export function agentSkillsRoot(userHome: string = homedir()): string {
	return join(userHome, ".omp", "agent", "managed-skills");
}

/** Directory of one installed skill (`<skills>/<name>/SKILL.md` and `revisions/` live here). */
export function skillDirOf(name: string, userHome: string = homedir()): string {
	return join(agentSkillsRoot(userHome), name);
}

/** Whether `<skills>/<name>/SKILL.md` is installed: the same safe-path check `installSkill` enforces, so the
 * pre-check and the install agree (a symlink or hard-linked file counts as not installed). */
export function isSkillInstalled(name: string, userHome: string = homedir()): boolean {
	try {
		return assertSafeSkillPath(join(skillDirOf(name, userHome), "SKILL.md"), "review", {
			requireFile: true,
			checkHardLink: true,
		});
	} catch {
		return false;
	}
}

/** Copies the skill's current SKILL.md to `revisions/<timestamp>.md` so an install overwrites a saved copy, not
 * the only one. Returns the revision path, or undefined when there is nothing to keep (first install). */
export function backupSkillRevision(dir: string, now: number): string | undefined {
	const current = join(dir, "SKILL.md");
	assertSafeSkillPath(dir, "backup", { requireDir: true });
	if (!assertSafeSkillPath(current, "backup", { requireFile: true, checkHardLink: true })) return undefined;
	const revisions = join(dir, SKILL_REVISIONS_DIR);
	assertSafeSkillPath(revisions, "backup", { requireDir: true });
	mkdirSync(revisions, { recursive: true, mode: 0o700 });
	const content = readFileSync(current);
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	for (let n = 1; ; n += 1) {
		const path = join(revisions, n === 1 ? `${stamp}.md` : `${stamp}-${n}.md`);
		try {
			writeExclusiveNoFollow(path, content, 0o600);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/**
 * Installs one approved proposal into `dir` (`<skills>/<name>`) exactly as the approval card named it: a `create`
 * never replaces an existing SKILL.md (an owner-written skill included) and a `patch` needs one to replace. The
 * previous SKILL.md becomes a revision first, so an approved patch stays reversible; returns that path (undefined
 * on a first install) and throws when the action does not match what is on disk.
 */
export function installSkill(dir: string, proposal: SkillProposal, now: number): string | undefined {
	return withSkillLock(dir, () => {
		const current = join(dir, "SKILL.md");
		for (const path of [dir, join(dir, SKILL_REVISIONS_DIR)])
			assertSafeSkillPath(path, "install", { requireDir: true });
		const exists = assertSafeSkillPath(current, "install", { requireFile: true, checkHardLink: true });
		if (proposal.name === SKILL_REVISIONS_DIR) throw new Error("install refused: revisions is a reserved name");
		if (proposal.action === "create" && exists)
			throw new Error(`create refused: ${proposal.name} already has a SKILL.md (only a patch may replace it)`);
		if (proposal.action === "patch" && !exists) throw new Error(`patch refused: ${proposal.name} is not installed`);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const revision = backupSkillRevision(dir, now);
		writeAtomicNoFollow(current, renderSkillFile(proposal), 0o600);
		return revision;
	});
}

/** `<stamp>.md` or `<stamp>-<n>.md` (a second revision in the same millisecond) as `[stamp, n]`. */
function revisionOrder(name: string): [string, number] {
	const match = /^(.*?)(?:-(\d+))?\.md$/.exec(name);
	return [match?.[1] ?? name, match?.[2] === undefined ? 1 : Number(match[2])];
}

/** Revision files of a skill, newest first (timestamp, then the same-millisecond counter); empty when there are none. */
export function listSkillRevisions(dir: string): string[] {
	try {
		return readdirSync(join(dir, SKILL_REVISIONS_DIR))
			.filter((name) => name.endsWith(".md"))
			.sort((a, b) => {
				const [stampA, nA] = revisionOrder(a);
				const [stampB, nB] = revisionOrder(b);
				return stampA < stampB ? 1 : stampA > stampB ? -1 : nB - nA;
			})
			.map((name) => join(dir, SKILL_REVISIONS_DIR, name));
	} catch {
		return [];
	}
}

/** Rolls the skill back to its newest revision (`jabbu-pocket skills rollback`). The swap keeps today's content in
 * the revision slot, so running it again restores it: an approved patch stays reversible both ways. */
export function rollbackSkill(dir: string): string {
	return withSkillLock(dir, () => {
		const current = join(dir, "SKILL.md");
		const revisions = join(dir, SKILL_REVISIONS_DIR);
		assertSafeSkillPath(dir, "rollback", { requireDir: true });
		if (!assertSafeSkillPath(current, "rollback", { requireFile: true, checkHardLink: true }))
			throw new Error(`skill not installed: ${dir}`);
		assertSafeSkillPath(revisions, "rollback", { requireDir: true });
		const newest = listSkillRevisions(dir)[0];
		if (newest === undefined) throw new Error(`no saved revision for ${dir}`);
		assertSafeSkillPath(newest, "rollback", { requireFile: true, checkHardLink: true });
		const outgoing = readFileSync(current);
		const previous = readFileSync(newest);
		const currentMode = lstatSync(current).mode & 0o777;
		const slotMode = lstatSync(newest).mode & 0o777;
		// Random exclusive temp files prevent pre-planted symlinks or concurrent writes from redirecting I/O outside `dir`.
		const stagedSlot = stageTempPath(newest, "rollback-tmp");
		const stagedCurrent = stageTempPath(current, "rollback-tmp");
		try {
			writeExclusiveNoFollow(stagedSlot, outgoing, slotMode);
			writeExclusiveNoFollow(stagedCurrent, previous, currentMode);
			renameSync(stagedSlot, newest);
		} catch (error) {
			rmSync(stagedSlot, { force: true });
			rmSync(stagedCurrent, { force: true });
			throw error;
		}
		try {
			renameSync(stagedCurrent, current);
		} catch (error) {
			// The slot already holds today's content: put the old revision back atomically so nothing is lost.
			writeAtomicNoFollow(newest, previous, slotMode);
			rmSync(stagedCurrent, { force: true });
			throw error;
		}
		return newest;
	});
}
