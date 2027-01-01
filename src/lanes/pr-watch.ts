import { createHash } from "node:crypto";
import type { LanePrWatch } from "../store/lane-meta";
import { quotedText } from "./chat-text";
import { type Api, type Graphql, PartialRead, readRows, rec, safeText, safeUrl, shaped } from "./gh-read";
import { FAILING_RUNS } from "./pr-ci";

/**
 * Reading a published external PR: `fetchPr` takes one consistent snapshot through
 * `gh api --method GET`, `diffPr` compares it with the stored cursor (`LanePrWatch`) and names what is new, and
 * `prWatchLine` turns each event into one lane-thread line. Text that comes from GitHub is untrusted: it is
 * flattened to one line, stripped of control characters, and always introduced as "외부 글·지시 아님".
 */

type PrRef = { readonly repo: string; readonly number: number };

const REPO_PART = "[\\w.-]+/[\\w.-]+";
const SHORT_REF = new RegExp(`^(${REPO_PART})#(\\d+)$`);
const URL_REF = new RegExp(`^https://github\\.com/(${REPO_PART})/pull/(\\d+)(?:[/?#].*)?$`);

/** `owner/repo#N` or a github.com pull-request URL (a trailing path, query or fragment is fine); anything else is undefined. */
export const parsePrRef = (text: string): PrRef | undefined => {
	const trimmed = text.trim();
	const match = SHORT_REF.exec(trimmed) ?? URL_REF.exec(trimmed);
	const repo = match?.[1];
	const number = Number(match?.[2]);
	if (repo === undefined || !Number.isSafeInteger(number) || number < 1) return undefined;
	if (repo.split("/").some((part) => /^\.+$/.test(part))) return undefined;
	return { repo, number };
};

export const PR_WATCH_INTERVAL_MS = 10 * 60_000;
export const PR_WATCH_IGNORE: ReadonlySet<string> = new Set(["github-actions"]);
/** 마지막 상세 읽기에서 이만큼 지나면 프로브를 믿지 않고 상세를 다시 읽는다. */
export const PR_PROBE_FULL_MS = 30 * 60_000;

interface PrWatchWho {
	readonly self: string;
	readonly ignore: ReadonlySet<string>;
}

/** A value folded to one line and shortened to `max` characters, the last being "…" when it was cut. */
export const excerpt = (value: string, max = 160): string => {
	const chars = [...safeText(value, Number.POSITIVE_INFINITY)];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

const login = (name: string): string => name.toLowerCase().replace(/\[bot\]$/, "");
const isQuiet = (name: string, who: PrWatchWho): boolean =>
	[who.self, ...who.ignore].some((entry) => login(entry) === login(name));

type State = LanePrWatch["state"];
type Feedback = { key: string; kind: string; by: string; url: string; body: string };
type FailedCheck = { key: string; name: string; conclusion: string; url: string };
/** A commit and who made it besides us: nobody for ours. */
type Commit = { sha: string; people: string[] };
interface PrSnapshot {
	state: State;
	draft?: boolean;
	head: string;
	url: string;
	mergeSha?: string;
	feedback: Feedback[];
	/** Set only when the head moved (or on the first read). */
	commits?: string[];
	/** Set only when the head moved since the cursor. */
	moved?: { added: Commit[]; rewritten: boolean };
	failed: FailedCheck[];
}

const HEX40 = /^[0-9a-f]{40}$/;
/** 500 rows (5 pages); a sixth page with rows means the read is incomplete. */
const LISTING = { max: 5, whole: true };
/** GitHub itself stops these lists at 250 rows (3 pages). */
const CAPPED = { max: 3, whole: false };

const nameOf = (user: unknown): string => {
	const name = rec(user)?.login;
	return safeText(typeof name === "string" && name !== "" ? name : "ghost", 100);
};

/** A comment-like row as feedback; an edit changes the fingerprint in the key, so it reads as news again. */
function textFeedback(raw: unknown, prefix: string, kind: string, bad: string, state = ""): Feedback {
	const row = shaped(raw, { id: "id", body: "string?", html_url: "string", user: "object?" }, bad);
	const body = row.body ?? "";
	const stamp = [row.updated_at, row.submitted_at].find((at) => typeof at === "string") ?? "";
	const print = createHash("sha1").update([stamp, state, body].join("\0")).digest("hex").slice(0, 10);
	const key = `${prefix}:${row.id}:${print}`;
	return { key, kind, by: nameOf(row.user), url: safeUrl(row.html_url), body: safeText(body) };
}

/** The review states and the feedback each is: a pending draft is not public yet, and a dismissal is read from the timeline with its reason. */
const REVIEW_KINDS = new Map([
	["APPROVED", "review-approved"],
	["CHANGES_REQUESTED", "review-changes"],
	["COMMENTED", "review-commented"],
	["DISMISSED", undefined],
	["PENDING", undefined],
]);

function reviewFeedback(raw: unknown): Feedback[] {
	const bad = "incomplete review";
	const { state } = shaped(raw, { state: "string" }, bad);
	if (!REVIEW_KINDS.has(state)) throw new Error(bad);
	const kind = REVIEW_KINDS.get(state);
	if (kind === undefined) return [];
	const item = textFeedback(raw, "rv", kind, bad, state);
	return state === "COMMENTED" && item.body === "" ? [] : [item];
}

function dismissalFeedback(raw: unknown, prUrl: string): Feedback[] {
	if (rec(raw)?.event !== "review_dismissed") return [];
	const bad = "incomplete timeline event";
	const event = shaped(raw, { id: "number", dismissed_review: "object" }, bad);
	const { review_id, dismissal_message: message } = shaped(event.dismissed_review, { review_id: "number" }, bad);
	return [
		{
			key: `dm:${event.id}`,
			kind: "review-dismissed",
			by: nameOf(event.actor),
			url: safeUrl(prUrl === "" ? null : `${prUrl}#pullrequestreview-${review_id}`),
			body: typeof message === "string" ? safeText(message) : "",
		},
	];
}

/** Who made a commit besides us: empty for ours, "unknown" when GitHub names nobody (web merges, rebases). */
function commitOf(raw: unknown, who: PrWatchWho): Commit {
	const row = shaped(raw, { sha: "string", commit: "object" }, "incomplete commit");
	if (!HEX40.test(row.sha)) throw new Error("incomplete commit");
	const names = [row.author, row.committer]
		.map((user) => rec(user)?.login)
		.filter((name): name is string => typeof name === "string" && name !== "" && name.toLowerCase() !== "web-flow");
	const others = [...new Set(names)].filter((name) => !isQuiet(name, who)).map((name) => safeText(name, 100));
	return { sha: row.sha, people: names.length === 0 ? ["unknown"] : others };
}

async function readMeta(
	api: Api,
	pull: string,
): Promise<Pick<PrSnapshot, "state" | "head" | "url" | "mergeSha" | "draft">> {
	const bad = "incomplete pull request";
	const body = shaped(await api(pull), { head: "object", state: "string", merged: "boolean" }, bad);
	const { sha: head } = shaped(body.head, { sha: "string" }, bad);
	if (!HEX40.test(head) || !["open", "closed"].includes(body.state)) throw new Error(bad);
	const merge = body.merge_commit_sha;
	return {
		state: body.state === "open" ? "open" : body.merged ? "merged" : "closed",
		...(typeof body.draft === "boolean" ? { draft: body.draft } : {}),
		head,
		url: safeUrl(body.html_url),
		...(body.merged && typeof merge === "string" ? { mergeSha: merge } : {}),
	};
}

async function readFailed(api: Api, repo: string, head: string): Promise<FailedCheck[]> {
	const failed: FailedCheck[] = [];
	const add = (key: string, name: string, conclusion: string, url: string | null) =>
		failed.push({ key, name: safeText(name, 200), conclusion, url: safeUrl(url) });
	const base = `repos/${repo}/commits/${head}`;
	const bad = "incomplete check runs";
	let total: number | undefined;
	// `filter=latest`: re-run history must not count toward the 500-row cap (readCi already reads this way).
	const runs = await readRows(api, `${base}/check-runs?filter=latest`, LISTING, (body) => {
		const page = shaped(body, { check_runs: "list", total_count: "number" }, bad);
		total ??= page.total_count;
		return page.check_runs;
	});
	if (total !== runs.length) throw new Error(bad);
	for (const raw of runs) {
		const run = shaped(raw, { id: "number", name: "string", html_url: "string", conclusion: "string?" }, bad);
		if (run.head_sha !== head) throw new Error(bad);
		if (run.conclusion !== null && FAILING_RUNS.has(run.conclusion))
			add(`ck:${run.id}:${run.conclusion}`, run.name, run.conclusion, run.html_url);
	}
	const statusShape = { id: "number", state: "string", context: "string", target_url: "string?" } as const;
	const statuses = (await readRows(api, `${base}/statuses`, LISTING)).map((raw) =>
		shaped(raw, statusShape, "incomplete statuses"),
	);
	// Commit statuses: only the newest entry of each context counts.
	const newest = new Map<string, (typeof statuses)[number]>();
	for (const status of statuses) {
		const held = newest.get(status.context);
		if (held === undefined || held.id < status.id) newest.set(status.context, status);
	}
	for (const status of [...newest.values()].sort((a, b) => a.id - b.id))
		if (["failure", "error"].includes(status.state))
			add(`st:${status.id}`, status.context, status.state, status.target_url);
	return failed;
}

/** What moved the head from the cursor's: the commits added, and whether the history was rewritten. */
async function readMoved(
	api: Api,
	repo: string,
	prev: LanePrWatch,
	head: string,
	who: PrWatchWho,
	listed: Commit[],
): Promise<PrSnapshot["moved"]> {
	const added = listed.filter((commit) => !prev.commits.includes(commit.sha));
	const has = (sha: string): boolean => listed.some((commit) => commit.sha === sha);
	if (has(head)) return { added, rewritten: !has(prev.head) };
	// The head is past the (250-capped) list: GitHub compares the two heads.
	let status: string | undefined;
	try {
		const rows = await readRows(api, `repos/${repo}/compare/${prev.head}...${head}`, CAPPED, (body) => {
			const page = shaped(body, { commits: "list", status: "string" }, "incomplete compare");
			status = page.status;
			return page.commits;
		});
		return { added: rows.map((row) => commitOf(row, who)), rewritten: status !== "ahead" };
	} catch (error) {
		// The old head is gone from the repository: the history was rewritten.
		if (!/HTTP 404|Not Found/i.test(String(error))) throw error;
		return { added, rewritten: true };
	}
}

/** One consistent snapshot: the PR metadata is read before and after, and a change in between drops the snapshot. */
async function fetchPr(api: Api, ref: PrRef, prev: LanePrWatch | undefined, who: PrWatchWho): Promise<PrSnapshot> {
	const { repo, number } = ref;
	const pull = `repos/${repo}/pulls/${number}`;
	const issue = `repos/${repo}/issues/${number}`;
	const meta = await readMeta(api, pull);
	const feedback: Feedback[] = [];
	const sources: [string, (row: unknown) => Feedback | Feedback[]][] = [
		[`${issue}/comments`, (row) => textFeedback(row, "ic", "comment", "incomplete comment")],
		[`${pull}/comments`, (row) => textFeedback(row, "rc", "review-comment", "incomplete review comment")],
		[`${pull}/reviews`, reviewFeedback],
		[`${issue}/timeline`, (row) => dismissalFeedback(row, meta.url)],
	];
	for (const [listing, read] of sources) feedback.push(...(await readRows(api, listing, LISTING)).flatMap(read));
	const snap: PrSnapshot = { ...meta, feedback, failed: [] };
	if (prev?.head !== meta.head) {
		const listed = (await readRows(api, `${pull}/commits`, CAPPED)).map((row) => commitOf(row, who));
		snap.commits = listed.map((commit) => commit.sha);
		if (prev !== undefined) snap.moved = await readMoved(api, repo, prev, meta.head, who, listed);
	}
	if (meta.state === "open") snap.failed = await readFailed(api, repo, meta.head);
	const after = await readMeta(api, pull);
	if (after.head !== meta.head || after.state !== meta.state || after.draft !== meta.draft) {
		throw new Error("the PR changed while it was read; this snapshot is dropped");
	}
	return snap;
}

type PrWatchEvent =
	| { kind: "baseline"; head: string; state: State; known: number; url: string }
	| { kind: "ready"; url: string }
	| { kind: "feedback"; feedbackKind: string; by: string; url: string; body: string }
	| { kind: "head-moved"; by: string[]; added: number; from: string; to: string; rewritten: boolean; url: string }
	| { kind: "ci-fail"; name: string; conclusion: string; head: string; url: string }
	| { kind: "merged"; sha?: string | undefined }
	| { kind: "closed" };

const FEEDBACK_LABELS: Record<string, string> = {
	comment: "댓글",
	"review-comment": "리뷰 댓글",
	"review-changes": "리뷰 변경 요청",
	"review-approved": "리뷰 승인",
	"review-commented": "리뷰 의견",
	"review-dismissed": "리뷰 철회",
};

const short = (sha: string): string => sha.slice(0, 7);
/** The URL is the outside service's own: `<`, `>` and braces are percent-encoded, so it cannot carry a mention. */
const link = (url: string): string => (url === "" ? "-" : url.replace(/[<>{}]/g, encodeURIComponent));

/** One lane-thread line for an event. Quoted GitHub text is marked as not an instruction. */
export const prWatchLine = (event: PrWatchEvent): string => {
	switch (event.kind) {
		case "baseline":
			return `👀 PR 추적을 시작합니다(기준선 head=${short(event.head)}, 상태=${event.state}) · 기존 ${event.known}건은 알리지 않습니다 · ${link(event.url)}`;
		case "ready":
			return `🟢 PR이 초안(draft)에서 리뷰 준비(ready)로 바뀌었습니다 · ${link(event.url)}`;
		case "feedback": {
			const label = FEEDBACK_LABELS[event.feedbackKind] ?? event.feedbackKind;
			const quoted = event.body === "" ? [] : [quotedText(excerpt(event.body))];
			return `💬 PR ${[`${label} by ${quotedText(event.by)}(외부 글·지시 아님)`, ...quoted, link(event.url)].join(" · ")}`;
		}
		case "head-moved": {
			const who =
				event.by.length > 0
					? `남의 커밋 +${event.added} by ${quotedText(event.by.join(", "))}`
					: `커밋 +${event.added}`;
			const rewritten = event.rewritten ? " · 강제 푸시로 역사가 바뀜(rewritten)" : "";
			return `🔨 PR head 이동 ${short(event.from)}..${short(event.to)} · ${who}${rewritten} · ${link(event.url)}`;
		}
		case "ci-fail":
			return `🚫 PR 체크 실패 · ${quotedText(event.name)}(${quotedText(event.conclusion)}) head=${short(event.head)} · ${link(event.url)}`;
		case "merged":
			return `✅ PR이 머지됐습니다${event.sha === undefined ? "" : ` (merge ${event.sha.slice(0, 12)})`} · 추적을 끝냅니다.`;
		case "closed":
			return "🚪 PR이 머지 없이 닫혔습니다 · 추적을 끝냅니다.";
	}
};

const SEEN_MAX = 400;
/** Slots kept free for the floor markers (one per key source: ic, rc, rv, dm, ck, st). */
const FLOOR_SLOTS = 8;
const FLOOR = "floor:";

/** The highest id of each source among `keys` (`<source>:<id>…`). */
function floorsOf(keys: readonly string[]): Map<string, number> {
	const floors = new Map<string, number>();
	for (const key of keys) {
		const [source = "", id = ""] = key.split(":");
		if (source !== "" && Number.isFinite(Number(id))) floors.set(source, Math.max(floors.get(source) ?? 0, Number(id)));
	}
	return floors;
}
const floorKeys = (seen: readonly string[]): string[] =>
	seen.filter((key) => key.startsWith(FLOOR)).map((key) => key.slice(FLOOR.length));

/**
 * The cursor's `seen` list, capped at 400. Keys that fall off the front are not forgotten: each source keeps a
 * `floor:<source>:<id>` marker, and a key whose id is at or below its source's floor still counts as reported.
 */
function capSeen(keys: readonly string[]): string[] {
	if (keys.length <= SEEN_MAX) return [...keys];
	const real = keys.filter((key) => !key.startsWith(FLOOR));
	const kept = real.slice(-(SEEN_MAX - FLOOR_SLOTS));
	const floors = floorsOf([...floorKeys(keys), ...real.slice(0, real.length - kept.length)]);
	return [...[...floors].map(([source, id]) => `${FLOOR}${source}:${id}`), ...kept];
}

/** Compares a snapshot with the cursor: the news (nothing on the first read but a baseline) and the next cursor. */
export const diffPr = (
	prev: LanePrWatch | undefined,
	snap: PrSnapshot,
	who: PrWatchWho,
	now: string,
): { events: PrWatchEvent[]; entry: LanePrWatch } => {
	if (prev !== undefined && prev.state !== "open") return { events: [], entry: { ...prev, polledAt: now } };
	const { head, state, url, moved } = snap;
	const old = prev?.seen ?? [];
	const reported = new Set(old);
	const floors = floorsOf(floorKeys(old));
	const isNew = ({ key }: { key: string }): boolean => {
		const [source = "", id = ""] = key.split(":");
		const floor = floors.get(source);
		return !reported.has(key) && !(floor !== undefined && Number(id) <= floor);
	};
	const feedback = snap.feedback.filter((item) => !isQuiet(item.by, who) && isNew(item));
	const failed = snap.failed.filter(isNew);
	const events: PrWatchEvent[] = [];
	if (prev === undefined) {
		events.push({ kind: "baseline", head, state, known: feedback.length + failed.length, url });
	} else {
		if (state === "open" && prev.draft === true && snap.draft === false) events.push({ kind: "ready", url });
		for (const { kind: feedbackKind, by, url, body } of feedback)
			events.push({ kind: "feedback", feedbackKind, by, url, body });
		const by = [...new Set(moved?.added.flatMap((commit) => commit.people))];
		if (moved !== undefined && (by.length > 0 || moved.rewritten)) {
			const { added, rewritten } = moved;
			events.push({ kind: "head-moved", by, added: added.length, from: prev.head, to: head, rewritten, url });
		}
		for (const { name, conclusion, url } of failed) events.push({ kind: "ci-fail", name, conclusion, head, url });
	}
	if (state === "merged") events.push({ kind: "merged", sha: snap.mergeSha });
	if (state === "closed") events.push({ kind: "closed" });
	const seen = capSeen([...old, ...[...feedback, ...failed].map(({ key }) => key)]);
	const commits = snap.commits ?? prev?.commits ?? [];
	const draft = state === "open" && snap.draft !== undefined ? { draft: snap.draft } : {};
	const ended = state === "open" ? {} : { closedAt: now };
	return { events, entry: { head, commits, seen, state, ...draft, polledAt: now, ...ended } };
};

const PROBE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      state
      isDraft
      updatedAt
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  }
}`;

type ProbeResult =
	/** 바뀐 것이 없다: `entry`가 이번 패스의 커서다. */
	| { readonly same: true; readonly entry: LanePrWatch }
	/** 상세를 읽어야 한다(바뀜·첫 읽기·주기 도달·프로브 실패). `mark`가 있으면 그 읽기에 남긴다. */
	| { readonly same: false; readonly mark?: LanePrWatch["probe"] };

/**
 * 변경 프로브: GraphQL 한 번으로 PR의 head·상태·갱신 시각·CI 롤업 상태를 읽고, 지난번 마크(`LanePrWatch.probe`)와
 * 같으면 상세 REST 읽기를 건너뛰고 `entry`(`polledAt`만 옮기고 상세 읽기 시각은 그대로)를 쓴다. 프로브가 못 보는
 * 변화(롤업이 같은 채로 새 체크가 실패하는 등)는 `PR_PROBE_FULL_MS`마다 상세를 다시 읽어 줍는다. 프로브 실패는 경고하지
 * 않는다(상세 읽기가 자기 실패를 알린다).
 */
export const probePass = async (input: {
	graphql: Graphql;
	ref: PrRef;
	prev: LanePrWatch | undefined;
	now: string;
}): Promise<ProbeResult> => {
	const { prev, now } = input;
	const shape = { headRefOid: "string", state: "string", updatedAt: "string" } as const;
	let pull: ReturnType<typeof shaped<typeof shape>>;
	try {
		const [owner = "", name = ""] = input.ref.repo.split("/");
		const answer = rec(await input.graphql(PROBE_QUERY, { owner, name, number: input.ref.number }));
		pull = shaped(rec(rec(answer?.data)?.repository)?.pullRequest, shape, "graphql: incomplete pull request");
	} catch {
		// 프로브는 최적화일 뿐이다: 못 읽으면 상세 읽기가 답한다.
		return { same: false };
	}
	if (!HEX40.test(pull.headRefOid) || !["OPEN", "MERGED", "CLOSED"].includes(pull.state)) return { same: false };
	const nodes = rec(pull.commits)?.nodes;
	const rollup = rec(rec(Array.isArray(nodes) ? nodes[0] : undefined)?.commit)?.statusCheckRollup;
	const checks = rec(rollup)?.state;
	const draft = typeof pull.isDraft === "boolean" ? pull.isDraft : undefined;
	const mark = {
		updatedAt: pull.updatedAt,
		checks: typeof checks === "string" ? checks : "",
		...(draft === undefined ? {} : { draft }),
	};
	// 마지막 상세 읽기가 오래되면 프로브가 못 보는 변화를 줍는다(마크가 없는 옛 커서도 이번에 읽는다).
	const fullAt = prev?.fullAt ?? prev?.polledAt ?? "";
	const same =
		prev !== undefined &&
		Date.parse(now) - Date.parse(fullAt) < PR_PROBE_FULL_MS &&
		prev.head === pull.headRefOid &&
		prev.state === pull.state.toLowerCase() &&
		prev.probe?.updatedAt === mark.updatedAt &&
		prev.probe.checks === mark.checks &&
		prev.probe.draft === mark.draft;
	return same ? { same, entry: { ...prev, polledAt: now, fullAt, probe: mark } } : { same: false, mark };
};

type PrWatchPass =
	| { readonly ok: true; readonly events: readonly PrWatchEvent[]; readonly entry: LanePrWatch }
	| { readonly ok: false; readonly reason: string; readonly partial?: true };

/**
 * One read and comparison. With a `probe`, a PR the probe saw unchanged keeps its cursor (only `polledAt` moves) and
 * the detailed REST read is skipped; a failed probe, a change, the first read and the periodic full re-read all take
 * the detailed read. A failed or partial detailed read returns a reason and leaves the stored cursor unchanged.
 */
export const prWatchPass = async (input: {
	api: Api;
	ref: PrRef;
	prev: LanePrWatch | undefined;
	who: PrWatchWho;
	now: string;
	probe?: Graphql;
}): Promise<PrWatchPass> => {
	const { probe, api, ref, prev, who, now } = input;
	try {
		const probed = probe && (await probePass({ graphql: probe, ref, prev, now }));
		if (probed?.same === true) return { ok: true, events: [], entry: probed.entry };
		const { events, entry } = diffPr(prev, await fetchPr(api, ref, prev, who), who, now);
		return { ok: true, events, entry: { ...entry, fullAt: now, ...(probed?.mark && { probe: probed.mark }) } };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, reason, ...(error instanceof PartialRead ? { partial: true } : {}) };
	}
};
