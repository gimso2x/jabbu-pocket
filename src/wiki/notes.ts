import { createHash } from "node:crypto";
import type { JabbuConfig } from "../config";
import { dispatchEnv, type ProcessRunner, realProcessRunner } from "../dispatch/omp";
import type { LaneRow } from "../lanes/status";
import type { Logger } from "../log";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { WikiTurnRow } from "../store/db-rows";
import { type AcceptanceItem, parseOutcome, parseSpec, specSection } from "../tasks/docs";
import type { TaskRow } from "../tasks/ledger";
import { gitCommonDir, repoMatchesCommonDir } from "../tasks/repo-match";
import { localDay } from "../time";
import { type SweepSpawner, type WikiNote, type WikiNotesConfig, writeNote } from "./outbox";
import { retryDrafts } from "./retry-drafts";
import { ANSWER_KEEP, keepText, REQUEST_KEEP, substantiveAnswer, turnGroupKey, turnNoteChunks } from "./turns";

/**
 * Work-unit result notes for the wiki: one structured note when a [TASK] is
 * `done`, a worktree lane `landed`, or a conversation's day of turns is over (`./turns`). Collected before a landing
 * removes the worktree (a draft in `wiki_notes`), completed with the landing result, written to the wiki client's
 * outbox once (`wiki_notes` remembers it). A failing write is a `wiki_note_failed` warning and nothing else.
 */

const COMMITS_MAX = 20;
const GOAL_MAX = 800;
const CRITERION_MAX = 300;
const EVIDENCE_MAX = 200;
const TITLE_MAX = 60;
const GIT_TIMEOUT_MS = 20_000;
/** The startup pass only looks at tasks closed this recently (a note missed while the daemon was down). */
const BACKFILL_MS = 3 * 24 * 60 * 60 * 1000;
/** Sent notes and rows are forgotten after this long. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const NOT_CORE_LANDING = "코어 착지가 아니라 `jabbu-pocket tasks close --as done`으로 닫힘";
const UNASSIGNED = "unassigned";

type Result = "통과" | "실패" | "확인 불가";

interface DraftCommit {
	sha: string;
	subject: string;
}

/** What a task or lane note says, kept as JSON until the note is written; markdown only at the end (`renderNote`). */
export interface NoteDraft {
	kind: "task" | "lane";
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
		| "wikiNoteState"
		| "saveWikiDraft"
		| "dropWikiDraft"
		| "markWikiNoteSent"
		| "addWikiTurn"
		| "listUnsentWikiTurns"
		| "markWikiTurnsSent"
		| "pruneWikiNotes"
		| "turnTexts"
		| "getLaneByOrigin"
		| "listLanes"
	> & { tasks: Pick<Store["tasks"], "get" | "listDoneSince" | "hasOrigin"> };
	log: Logger;
	clock: { now(): number };
	timezone: string;
	/** Reads `docs/tasks/<id>/<name>` of a task on its own host; `undefined` = no such file or the host cannot say. */
	readTaskDoc: (row: TaskRow, name: "spec.md" | "outcome.md") => Promise<string | undefined>;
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
const hashOf = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 10);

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
		const argv = ["git", "-C", dir, ...args];
		const result = await this.#run(argv, { timeoutMs: GIT_TIMEOUT_MS, env: dispatchEnv(process.env) });
		return result.code === 0 ? result.stdout : undefined;
	}

	async #commitsOf(dir: string, range: string): Promise<DraftCommit[]> {
		const out = await this.#git(dir, ["log", "--reverse", "--format=%H%x09%s", range]);
		const lines = (out ?? "").split("\n").slice(0, COMMITS_MAX);
		return lines
			.filter((line) => line.includes("\t"))
			.map((line) => line.split("\t"))
			.map(([sha, ...subject]) => ({ sha: (sha as string).slice(0, 12), subject: oneLine(subject.join("\t"), 120) }));
	}

	/** The `docs(task): <id> 4문서` commit reachable from `ref`, if any. */
	async #docsCommit(dir: string, taskId: string, ref: string): Promise<string | undefined> {
		const args = ["log", "-1", "--format=%H", "--fixed-strings", `--grep=docs(task): ${taskId} 4문서`, ref];
		return (await this.#git(dir, args))?.trim() || undefined;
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
			// Saved before the write like taskDone: a failed write leaves the draft for the next flush.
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

	// ---- tasks ----

	/** Called right before the core lands a local [TASK]: keeps the content its worktree is about to lose. */
	async taskDraft(row: TaskRow): Promise<void> {
		const config = this.#deps.config();
		if (config === undefined) return;
		const sourceId = taskSourceId(row);
		try {
			if (this.#deps.store.wikiNoteState(sourceId)?.state === "sent") return;
			const draft = await this.#taskDraftOf(config, row);
			if (draft !== undefined) this.#deps.store.saveWikiDraft(sourceId, JSON.stringify(draft));
		} catch (error) {
			this.#fail(sourceId, error);
		}
	}

	/** The landing did not end `done`: its draft is not needed. */
	taskDropDraft(row: TaskRow): void {
		this.#deps.store.dropWikiDraft(taskSourceId(row));
	}

	/**
	 * The task is `done` in the ledger (a core landing, or `tasks close --as done` and `tasks_sync`): completes its draft
	 * (or collects one from the docs and branch that are still there) and writes the note, once. `landing`: what the
	 * core's landing did.
	 */
	async taskDone(taskId: string, landing?: string[]): Promise<void> {
		const config = this.#deps.config();
		if (config === undefined) return;
		const sourceId = `jabbu-task-${taskId}`;
		try {
			const row = this.#deps.store.tasks.get(taskId);
			if (row?.status !== "done") return;
			const known = this.#deps.store.wikiNoteState(sourceId);
			if (known?.state === "sent") return;
			const draft =
				known?.state === "draft" && known.draft !== ""
					? (JSON.parse(known.draft) as NoteDraft)
					: await this.#taskDraftOf(config, row);
			if (draft === undefined) return;
			draft.landing = { lines: landing ?? draft.landing?.lines ?? [NOT_CORE_LANDING] };
			this.#deps.store.saveWikiDraft(sourceId, JSON.stringify(draft));
			this.#write(config, renderNote(draft));
		} catch (error) {
			this.#fail(sourceId, error);
		}
	}

	/** Startup pass: `done` tasks of the last three days that never got their note (closed while the daemon was down). */
	async backfillTasks(): Promise<void> {
		if (this.#deps.config() === undefined) return;
		for (const row of this.#deps.store.tasks.listDoneSince(this.#deps.clock.now() - BACKFILL_MS))
			await this.taskDone(row.taskId);
	}

	async #taskDraftOf(config: WikiNotesConfig, row: TaskRow): Promise<NoteDraft | undefined> {
		if (!(await this.#wanted(config, row.repo))) return undefined;
		let [specText, outcomeText] = await Promise.all([
			this.#deps.readTaskDoc(row, "spec.md"),
			this.#deps.readTaskDoc(row, "outcome.md"),
		]);
		let commits: DraftCommit[] = [];
		let docs: string | undefined;
		if (row.host === null) {
			docs = await this.#docsCommit(row.repo, row.taskId, `refs/heads/${row.branch}`);
			const end = docs === undefined ? (row.checks?.head ?? "HEAD") : `refs/heads/${row.branch}`;
			docs ??= await this.#docsCommit(row.repo, row.taskId, "--all");
			if (docs !== undefined && (await this.#git(row.repo, ["merge-base", "--is-ancestor", docs, end])) !== undefined)
				commits = await this.#commitsOf(row.repo, `${docs}..${end}`);
		}
		if (docs !== undefined && (specText === undefined || outcomeText === undefined)) {
			specText ??= await this.#git(row.repo, ["show", `${docs}:docs/tasks/${row.taskId}/spec.md`]);
			outcomeText ??= await this.#git(row.repo, ["show", `${docs}:docs/tasks/${row.taskId}/outcome.md`]);
		}
		const spec = specText === undefined ? undefined : parseSpec(specText);
		const outcome = outcomeText === undefined ? undefined : parseOutcome(outcomeText);
		const checked = new Map((spec?.acceptance ?? []).map((item) => [item.id, item.checked]));
		const registered: AcceptanceItem[] = row.acceptance;
		const criteria = registered.map((item) => {
			const evidence = outcome?.sections.get(item.id);
			const lines = [...(evidence?.tests ?? []), ...(evidence?.files ?? []).map((file) => `산출물 ${file}`)];
			const result: Result = checked.get(item.id) === true ? "통과" : "확인 불가";
			return {
				id: item.id,
				text: oneLine(item.text, CRITERION_MAX),
				result,
				evidence: lines.map((l) => oneLine(l, EVIDENCE_MAX)),
			};
		});
		if (commits.length === 0) {
			const seen = new Set<string>();
			for (const value of [...(outcome?.sections.values() ?? [])].flatMap((section) => section.commits)) {
				const [sha, ...subject] = value.split(/\s+/);
				if (sha === undefined || seen.has(sha)) continue;
				seen.add(sha);
				commits.push({ sha: sha.slice(0, 12), subject: oneLine(subject.join(" "), 120) });
			}
		}
		const goal = spec === undefined ? undefined : goalOf(specText ?? "");
		return {
			kind: "task",
			sourceId: taskSourceId(row),
			project: await this.#projectOf(row.repo),
			title: `작업 결과: ${oneLine(row.title, 100)}`,
			goal: oneLine(goal ?? row.title, GOAL_MAX),
			criteria,
			commits,
			summary: outcome?.summary ?? [],
			leftovers: [],
			source: [`TASK ${row.taskId} (위험도 ${row.risk})`, `스레드 ${row.threadRef}`, `호스트 ${row.host ?? "로컬"}`],
		};
	}

	// ---- conversation turns ----

	/**
	 * A conversation turn ended: kept in the turn ledger at once, because the day's note goes out later — one row per
	 * repository it committed in, or one `repo=''` row when it committed nowhere but was `answered` with a substantive
	 * body. A lane's or [TASK]'s own thread is left to their result notes.
	 */
	async recordTurn(turn: {
		originKey: string;
		opRef: string;
		threadRef: string;
		rows: readonly { repo: string; headBefore: string; headAfter: string; endedAt: number }[];
		answered?: boolean;
	}): Promise<void> {
		const config = this.#deps.config();
		const { store, timezone, clock } = this.#deps;
		const groupKey = turnGroupKey(turn.originKey, turn.threadRef);
		if (config === undefined || config.turns === false || groupKey === undefined) return;
		try {
			if (store.getLaneByOrigin(turn.originKey) !== undefined || store.tasks.hasOrigin(turn.originKey)) return;
			const texts = store.turnTexts(turn.originKey, turn.opRef);
			const rows: { repo: string; headBefore: string; headAfter: string; endedAt: number }[] = [];
			for (const row of turn.rows)
				if (row.headBefore !== row.headAfter && (await this.#wanted(config, row.repo))) rows.push(row);
			if (rows.length === 0 && turn.answered === true && substantiveAnswer(texts.conclusion))
				rows.push({ repo: "", headBefore: "", headAfter: "", endedAt: clock.now() });
			for (const row of rows) {
				try {
					store.addWikiTurn({
						originKey: turn.originKey,
						opRef: turn.opRef,
						repo: row.repo,
						threadRef: turn.threadRef,
						groupKey,
						day: localDay(row.endedAt, timezone),
						inbound: keepText(texts.inbound, REQUEST_KEEP),
						conclusion: keepText(texts.conclusion, ANSWER_KEEP),
						commits:
							row.repo === ""
								? []
								: (await this.#commitsOf(row.repo, `${row.headBefore}..${row.headAfter}`)).slice(0, COMMITS_MAX),
						endedAt: row.endedAt,
					});
				} catch (error) {
					this.#fail(`turn:${turn.originKey}:${turn.opRef}:${row.repo}`, error);
				}
			}
		} catch (error) {
			this.#fail(`turn:${turn.originKey}:${turn.opRef}`, error);
		}
	}

	/**
	 * Writes the turn notes that are due: a thread's, thread-less channel's or DM's day once the day is over, cut at turn
	 * edges into follow-up notes (`-2`, `-3`, …) when long; rows of a group already written go out as a follow-up too.
	 * Each written chunk's rows are marked at once, so a later failure never sends an earlier chunk again.
	 */
	async flushTurns(): Promise<void> {
		const config = this.#deps.config();
		const { store, clock, timezone } = this.#deps;
		if (config === undefined || this.#flushing) return;
		this.#flushing = true;
		try {
			await retryDrafts(this, store, clock.now() - KEEP_MS);
			// Retention is independent of turn writing: turns off must not stop the 30-day prune.
			store.pruneWikiNotes(clock.now() - KEEP_MS);
			if (config.turns === false) return;
			const today = localDay(clock.now(), timezone);
			const groups = new Map<string, WikiTurnRow[]>();
			for (const row of store.listUnsentWikiTurns()) {
				const key = `${row.groupKey}|${row.day}`;
				groups.set(key, [...(groups.get(key) ?? []), row]);
			}
			for (const rows of groups.values()) {
				const first = rows[0] as WikiTurnRow;
				if (first.day >= today) continue;
				const sourceId = `jabbu-turns-${hashOf(first.groupKey)}-${first.day}`;
				// `repo=''` is no repository: `git -C ""` would answer for the daemon's own cwd.
				const repo = rows.find((row) => row.repo !== "")?.repo;
				const project = repo === undefined ? UNASSIGNED : await this.#projectOf(repo);
				let n = 1;
				let target = sourceId;
				for (const chunk of turnNoteChunks(rows)) {
					while (store.wikiNoteState(target)?.state === "sent") target = `${sourceId}-${++n}`;
					const title = `대화 작업: ${oneLine((chunk.rows[0] as WikiTurnRow).inbound, TITLE_MAX)}`;
					const note = {
						sourceId: target,
						title,
						summary: chunk.body,
						project,
						tags: ["jabbu", "session-log", "turns"],
					};
					if (!this.#write(config, note)) break;
					store.markWikiTurnsSent(chunk.rows.map((row) => row.id));
				}
			}
		} catch (error) {
			this.#fail("turns", error);
		} finally {
			this.#flushing = false;
		}
	}
}

/**
 * The repositories a conversation turn reads the HEAD of for its turn note: `wikiNotes.repos` when listed, otherwise
 * the bot's own work repositories `taskAutoLand.repos` (a list of every repository would be unbounded and "all" cannot
 * be read). No `wikiNotes`, no repository: no git.
 */
export function turnNoteRepos(config: Pick<JabbuConfig, "wikiNotes" | "taskAutoLand">): string[] {
	const notes = config.wikiNotes;
	if (notes === undefined || notes.turns === false) return [];
	return notes.repos?.length ? notes.repos : (config.taskAutoLand?.repos ?? []);
}

const laneSourceId = (lane: LaneRow): string | undefined =>
	lane.meta.laneId === undefined ? undefined : `jabbu-lane-${lane.meta.laneId}`;
const taskSourceId = (row: TaskRow): string => `jabbu-task-${row.taskId}`;

/** The `# 목표` section of a task's spec.md. */
function goalOf(spec: string): string | undefined {
	const lines = specSection(spec.replace(/\r\n/g, "\n").split("\n"), "목표");
	if (lines === undefined) return undefined;
	const text = lines.join(" ").trim();
	return text === "" ? undefined : text;
}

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
	if (draft.landing !== undefined) lines.push("", "## 착지", ...draft.landing.lines.map((line) => `- ${line}`));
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
