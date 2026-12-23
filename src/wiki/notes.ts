import { dispatchEnv, realProcessRunner } from "../dispatch/omp";
import { LOCAL_GIT_READ_ARGS, LOCAL_GIT_READ_ENV } from "../git-safe";
import { gitCommonDir, repoMatchesCommonDir } from "../lanes/repo-match";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { LaneRow } from "../store/lane-rows";
import { type SweepSpawner, type WikiNote, type WikiNotesConfig, writeNote } from "./outbox";
import { retryDrafts } from "./retry-drafts";

/**
 * Work-unit result notes for the wiki: one structured note when a worktree lane is `landed`. Collected before a landing
 * removes the worktree (a draft in `wiki_notes`), completed with the landing result, written to the wiki client's
 * outbox once (`wiki_notes` remembers it). A failing write is a `wiki_note_failed` warning and nothing else.
 */

const COMMITS_MAX = 20;
const GOAL_MAX = 800;
const CRITERION_MAX = 300;
const GIT_TIMEOUT_MS = 20_000;
/** Sent notes are forgotten after this long. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const UNASSIGNED = "unassigned";

type Result = "통과" | "실패" | "확인 불가";

interface DraftCommit {
	sha: string;
	subject: string;
}

/** What a lane note says, kept as JSON until the note is written; markdown only at the end (`renderNote`). */
export interface NoteDraft {
	kind: "lane";
	sourceId: string;
	project: string;
	title: string;
	goal: string;
	criteria: { id: string; text: string; result: Result; evidence: string[] }[];
	commits: DraftCommit[];
	/** Lines of the worker's or claim's own summary. */
	summary: string[];
	leftovers: string[];
	/** Where it came from: ids, thread, host. */
	source: string[];
	landing?: { lines: string[] };
}

export interface WikiNotesDeps {
	/** Read on every use: a config reload turns the notes on or off. */
	config: () => WikiNotesConfig | undefined;
	store: Pick<
		Store,
		"wikiNoteState" | "saveWikiDraft" | "dropWikiDraft" | "markWikiNoteSent" | "pruneWikiNotes" | "listLanes"
	>;
	log: Logger;
	clock: { now(): number };
	/** Test seams: the process runner for git, the sweep starter. */
	run?: ProcessRunner;
	spawnSweep?: SweepSpawner;
}

/** One line of a note, capped at `max`: masked whole before the flattening and the cut, which a secret would escape. */
export const oneLine = (text: string, max: number): string => {
	const flat = redact(text).replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	const end = max - 1; // a cut between the halves of an emoji drops the whole emoji
	return `${flat.slice(0, (flat.charCodeAt(end - 1) & 0xfc00) === 0xd800 ? end - 1 : end)}…`;
};

export class WikiNotes {
	readonly #deps: WikiNotesDeps;
	#flushing = false;

	constructor(deps: WikiNotesDeps) {
		this.#deps = deps;
	}

	get #run(): ProcessRunner {
		return this.#deps.run ?? realProcessRunner;
	}

	// ---- git helpers ----

	async #git(dir: string, args: string[]): Promise<string | undefined> {
		const argv = ["git", ...LOCAL_GIT_READ_ARGS, "-C", dir, ...args];
		const result = await this.#run(argv, {
			timeoutMs: GIT_TIMEOUT_MS,
			env: { ...dispatchEnv(process.env), ...LOCAL_GIT_READ_ENV },
		});
		return result.code === 0 ? result.stdout : undefined;
	}

	/** The commits made on this branch in `range`: `--first-parent` leaves out the base-branch commits a merge brought in. */
	async #commitsOf(dir: string, range: string): Promise<DraftCommit[]> {
		const out = await this.#git(dir, ["log", "--first-parent", "--reverse", "--format=%H%x09%s", range]);
		const lines = (out ?? "").split("\n").slice(0, COMMITS_MAX);
		return lines
			.filter((line) => line.includes("\t"))
			.map((line) => line.split("\t"))
			.map(([sha, ...subject]) => ({ sha: (sha as string).slice(0, 12), subject: oneLine(subject.join("\t"), 120) }));
	}

	/** The wiki project of a repository: the directory name of its git common dir's parent (the client's `project_for`). */
	async #projectOf(repo: string): Promise<string> {
		const parts = (await gitCommonDir(repo, this.#run))?.replace(/\/+$/, "").split("/") ?? [];
		return parts.length >= 2 ? (parts[parts.length - 2] as string) : UNASSIGNED;
	}

	/** Whether `wikiNotes.repos` lets this repository's work through (no list = all). */
	async #wanted(config: WikiNotesConfig, repo: string): Promise<boolean> {
		const repos = config.repos;
		return repos === undefined || repos.length === 0 ? true : await repoMatchesCommonDir(repo, repos, this.#run);
	}

	// ---- writing ----

	/** Writes the note and records it as sent; a sweep that never started leaves it unsent for a later retry. Returns whether it was sent. */
	#write(config: WikiNotesConfig, note: WikiNote): boolean {
		const { store, log } = this.#deps;
		try {
			const { sweepError } = writeNote(config, note, this.#deps.spawnSweep);
			if (sweepError !== undefined) {
				log.warn("wiki_note_failed", { source: note.sourceId, stage: "sweep", error: sweepError });
				return false;
			}
			store.markWikiNoteSent(note.sourceId);
			return true;
		} catch (error) {
			log.warn("wiki_note_failed", { source: note.sourceId, stage: "outbox", error: String(error).slice(0, 200) });
			return false;
		}
	}

	#fail(source: string, error: unknown): void {
		this.#deps.log.warn("wiki_note_failed", { source, stage: "collect", error: String(error).slice(0, 200) });
	}

	// ---- lanes ----

	/** Called when a landing begins, before it removes the worktree: keeps the lane's note content. */
	async laneDraft(lane: LaneRow): Promise<void> {
		const config = this.#deps.config();
		const sourceId = laneSourceId(lane);
		if (config === undefined || sourceId === undefined) return;
		try {
			if (this.#deps.store.wikiNoteState(sourceId)?.state === "sent") return;
			const draft = await this.#laneDraftOf(config, lane, sourceId);
			if (draft !== undefined) this.#deps.store.saveWikiDraft(sourceId, JSON.stringify(draft));
		} catch (error) {
			this.#fail(sourceId, error);
		}
	}

	/** The landing ended without a landed lane (blocked, sent back to work): the draft is not needed. */
	laneDropDraft(lane: LaneRow): void {
		const sourceId = laneSourceId(lane);
		if (sourceId !== undefined) this.#deps.store.dropWikiDraft(sourceId);
	}

	/** The lane is `landed` (`lane.meta.land` says how): completes its draft (or collects one) and writes the note. */
	async laneLanded(lane: LaneRow): Promise<void> {
		const config = this.#deps.config();
		const sourceId = laneSourceId(lane);
		const land = lane.meta.land;
		if (config === undefined || sourceId === undefined || land?.state !== "landed") return;
		try {
			const known = this.#deps.store.wikiNoteState(sourceId);
			if (known?.state === "sent") return;
			const draft =
				known?.state === "draft" && known.draft !== ""
					? (JSON.parse(known.draft) as NoteDraft)
					: await this.#laneDraftOf(config, lane, sourceId);
			if (draft === undefined) return;
			const { baseBranch, sha } = lane.meta;
			draft.landing = {
				lines: [
					`${baseBranch ?? "기준 브랜치"}에 머지${sha === undefined ? "" : ` (${sha.slice(0, 12)})`}`,
					land.pushed === undefined ? "push 없음(origin 원격 없음)" : `push ${land.pushed}`,
					...(land.preSha === undefined || land.preSha === "unknown" ? [] : [`머지 전 ${land.preSha.slice(0, 12)}`]),
				],
			};
			// Saved before the write: a failed write leaves the draft for the next flush.
			this.#deps.store.saveWikiDraft(sourceId, JSON.stringify(draft));
			this.#write(config, renderNote(draft));
		} catch (error) {
			this.#fail(sourceId, error);
		}
	}

	async #laneDraftOf(config: WikiNotesConfig, lane: LaneRow, sourceId: string): Promise<NoteDraft | undefined> {
		const { repo, baseSha, sha, acceptance, checks, claim, brief, leftovers, laneId } = lane.meta;
		const root = repo ?? lane.cwd;
		if (!(await this.#wanted(config, root))) return undefined;
		const results = checks?.results ?? [];
		const criteria = (acceptance ?? []).map((item) => {
			const own = results.filter((check) => check.id === item.id);
			const result: Result =
				own.length === 0
					? "확인 불가"
					: own.some((check) => !check.ok && check.inconclusive !== true)
						? "실패"
						: own.every((check) => check.ok)
							? "통과"
							: "확인 불가";
			const evidence =
				own.length === 0
					? ["자동 검사 없음"]
					: own.map(
							(check) => `${check.ok ? "ok" : "fail"}: ${oneLine(check.signal, 100)} — ${oneLine(check.detail, 100)}`,
						);
			return { id: item.id, text: oneLine(item.text, CRITERION_MAX), result, evidence };
		});
		const commits = baseSha === undefined || sha === undefined ? [] : await this.#commitsOf(root, `${baseSha}..${sha}`);
		return {
			kind: "lane",
			sourceId,
			project: await this.#projectOf(root),
			title: `작업 결과: ${oneLine(lane.title, 100)}`,
			goal: oneLine(brief ?? lane.title, GOAL_MAX),
			criteria,
			commits,
			summary: claim === undefined ? [] : [oneLine(claim.summary, 500)],
			leftovers: (leftovers ?? []).map((item) => `${item.blocking ? "[막힘] " : ""}${item.text}`),
			source: [`레인 ${laneId ?? lane.name}`, `스레드 ${lane.threadRef}`, "호스트 로컬"],
		};
	}

	/** Writes the lane notes that did not go out yet and forgets old sent ones. */
	async flush(): Promise<void> {
		const { store, clock } = this.#deps;
		if (this.#deps.config() === undefined || this.#flushing) return;
		this.#flushing = true;
		try {
			await retryDrafts(this, store);
			store.pruneWikiNotes(clock.now() - KEEP_MS);
		} catch (error) {
			this.#fail("flush", error);
		} finally {
			this.#flushing = false;
		}
	}
}

const laneSourceId = (lane: LaneRow): string | undefined =>
	lane.meta.laneId === undefined ? undefined : `jabbu-lane-${lane.meta.laneId}`;

/** The draft as the note the wiki gets. */
export function renderNote(draft: NoteDraft): WikiNote {
	const lines = ["## 목표", draft.goal, "", "## 수락기준 결과"];
	if (draft.criteria.length === 0) lines.push("- 등록된 수락기준 없음");
	for (const item of draft.criteria) {
		lines.push(`- ${item.id} (${item.result}): ${item.text}`);
		for (const evidence of item.evidence) lines.push(`  - ${evidence}`);
	}
	if (draft.summary.length > 0) lines.push("", "## 요약", ...draft.summary.map((line) => `- ${line}`));
	lines.push("", "## 커밋");
	if (draft.commits.length === 0) lines.push("- 확인된 커밋 없음");
	for (const commit of draft.commits.slice(0, COMMITS_MAX)) lines.push(`- \`${commit.sha}\` ${commit.subject}`);
	if (draft.commits.length > COMMITS_MAX) lines.push(`- 외 ${draft.commits.length - COMMITS_MAX}개`);
	if (draft.landing !== undefined) lines.push("", "## 반영", ...draft.landing.lines.map((line) => `- ${line}`));
	if (draft.leftovers.length > 0) lines.push("", "## 후속·남은 것", ...draft.leftovers.map((line) => `- ${line}`));
	lines.push("", "## 출처", ...draft.source.map((line) => `- ${line}`));
	return {
		sourceId: draft.sourceId,
		title: draft.title,
		summary: redact(lines.join("\n")),
		project: draft.project,
		tags: ["jabbu", "work-outcome", draft.kind],
	};
}
