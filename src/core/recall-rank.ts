import type { RecallCandidate } from "../store/db-rows";
import { autoFollowUpOpRefs, recallRankComparator } from "./recall-demote";

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const ENTITY_BOOST_WEIGHT = 1.5;
/** Recall ranking latency (ms) above which a `recall_slow` warning is logged. */
export const RECALL_SLOW_MS = 200;

const PARTICLES = [
	"에서",
	"으로",
	"에게",
	"한테",
	"까지",
	"부터",
	"처럼",
	"보다",
	"이랑",
	"은",
	"는",
	"이",
	"가",
	"을",
	"를",
	"에",
	"로",
	"와",
	"과",
	"도",
	"만",
	"의",
	"랑",
	"요",
];
// Adnominal verb endings (-한/-된): stripped in the same loop as PARTICLES, but kept out of
// PARTICLES itself — a lone "한" is a content noun (isSingleHangulNoun), not a particle, so it
// must stay a token. The same >= 2-character remainder guard keeps 2-syllable words
// (정한/말한/대한) pinned.
const VERB_ENDINGS = ["한", "된"];
const STOP_WORDS: ReadonlySet<string> = new Set(
	"그거 이거 저거 뭐 좀 해줘 했던 the and for that this with what".split(" "),
);

// Words that merely trigger a past reference ("저번에 말한 … 뭐였지") or ask the question, not the topic.
// Skipped scoring-side only: recallTokens still returns them (pinned by test/recall.test.ts), so a past
// question sharing only these words scores 0 instead of outranking the topical answer.
const QUERY_SCAFFOLD_WORDS: Record<string, true> = {
	저번: true,
	지난번: true,
	지난: true,
	아까: true,
	그때: true,
	예전: true,
	이전: true,
	어제: true,
	그저께: true,
	앞서: true,
	말한: true,
	말했던: true,
	얘기: true,
	얘기한: true,
	전에: true,
	전: true,
	기억: true,
	기억나: true,
	기억해: true,
	기억하: true,
	뭐였지: true,
	뭐였어: true,
	뭐지: true,
	뭐야: true,
	뭐였나: true,
	// Dependent nouns (의존명사): grammar, not topic — "말한 거", "할 수" share them with any doc.
	거: true,
	게: true,
	걸: true,
	것: true,
	건: true,
	수: true,
	last: true,
	time: true,
	earlier: true,
	previously: true,
	yesterday: true,
	remember: true,
	discussed: true,
	said: true,
	we: true,
	you: true,
};

const FILE_EXTS =
	"ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|yml|yaml|toml|py|sh|sql|db|tla|cfg|ini|env|log|txt|css|html|rs|go|java|rb|c|h|cpp|hpp";
const FILE_EXT_TAIL = new RegExp(`\\.(?:${FILE_EXTS})$`);
const GITHUB_URL_RE =
	/https?:\/\/github\.com\/([a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62})(?:\/(pull|issues)\/(\d{2,7}))?/g;
const ANY_URL_RE = /https?:\/\/[^\s)>\]"'`]+/g;
// The prefix guard excludes @, / and . (URL/email interiors) but not `:` — a `경로:`/`파일:`/`저장소:`
// label with no space is the natural compact form in chat, and URLs are stripped before these scans run.
const REL_PATH_RE = new RegExp(
	`(?:^|[^a-z0-9._/@-])(?:\\.\\/)?((?:[a-z0-9._-]+\\/)+[a-z0-9._-]+\\.(?:${FILE_EXTS}))(?![a-z0-9._/-])`,
	"g",
);
const ABS_PATH_RE = /(?:^|[^a-z0-9._/@-])((?:~\/|\/)[a-z0-9._-]+(?:\/[a-z0-9._-]+)+)(?![a-z0-9._/-])/g;
const BARE_FILE_RE = new RegExp(`(?:^|[^a-z0-9._/@-])([a-z0-9_-][a-z0-9._-]*\\.(?:${FILE_EXTS}))(?![a-z0-9._/-])`, "g");
const REPO_SLUG_RE = /(?:^|[^a-z0-9._/@-])([a-z0-9][a-z0-9._-]{1,62}\/[a-z0-9][a-z0-9._-]{1,62})(?![a-z0-9._/-])/g;
const TASK_ID_RE = /(?:^|[^a-z0-9_-])(t-\d{8}-\d{2,})(?![a-z0-9_-])/g;
const ISSUE_REF_RE = /(?:^|[^a-z0-9_&/#])(#\d{2,7})(?![a-z0-9_])/g;
const COMMIT_SHA_RE = /(?:^|[^a-z0-9_-])([0-9a-f]{7,40})(?![a-z0-9_-])/g;

export interface RecallScoreSummary {
	/** BM25 score over query words plus IDF-weighted technical entity boost. */
	score: number;
	/** BM25 component of `score`. */
	bm25Score: number;
	/** Technical entity boost component of `score`. */
	entityScore: number;
	/** Query words the candidate shares that are rare among the candidates. */
	sharedRare: number;
}

export interface RankedCandidate extends RecallScoreSummary {
	candidate: RecallCandidate;
}

export type RecallLogFields = {
	trigger: "past" | "fresh" | null;
	hits: number;
	found: number;
	bytes: number;
	topScore: number;
	topBm25: number;
	topEntity: number;
	topSharedRare: number;
	candidates?: number;
	elapsedMs?: number;
};

const roundScore = (n: number): number => Math.round(n * 1000) / 1000 || 0;
const roundMs = (n: number): number => Math.round(n * 10) / 10 || 0;

/** Picks score fields out of a ranked item into a standalone summary. */
export function scoreSummary({ score, bm25Score, entityScore, sharedRare }: RankedCandidate): RecallScoreSummary {
	return { score, bm25Score, entityScore, sharedRare };
}

/** Structured numeric log summary for `recall_injected` (carries no message text). */
export function recallLogFields(input: {
	trigger: "past" | "fresh" | null;
	hits: number;
	found: number;
	bytes: number;
	scores: readonly RecallScoreSummary[];
	candidates?: number;
	elapsedMs?: number;
}): RecallLogFields {
	const top = input.scores[0];
	return {
		trigger: input.trigger,
		hits: input.hits,
		found: input.found,
		bytes: input.bytes,
		topScore: top === undefined ? 0 : roundScore(top.score),
		topBm25: top === undefined ? 0 : roundScore(top.bm25Score),
		topEntity: top === undefined ? 0 : roundScore(top.entityScore),
		topSharedRare: top === undefined ? 0 : top.sharedRare,
		...(input.candidates === undefined ? {} : { candidates: input.candidates }),
		...(input.elapsedMs === undefined ? {} : { elapsedMs: roundMs(input.elapsedMs) }),
	};
}

/** A lone Hangul syllable (집, 차, 돈) is a content noun, not a fragment — but a lone particle (에, 가, 도) is not. */
function isSingleHangulNoun(word: string): boolean {
	return /^[\uAC00-\uD7A3]$/.test(word) && !PARTICLES.includes(word);
}

/** PARTICLES then VERB_ENDINGS keyed by last character code, in matching order (every ending is one or two BMP characters). */
const ENDINGS_BY_LAST = Map.groupBy([...PARTICLES, ...VERB_ENDINGS], (ending) => ending.charCodeAt(ending.length - 1));

const SURROGATE = /[\uD800-\uDFFF]/;

/** Lowercased word stream (duplicates kept for BM25 TF), Korean particles stripped, short/stop words removed. */
function recallTermList(text: string): string[] {
	const tokens: string[] = [];
	const astral = SURROGATE.test(text);
	for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
		let word = raw;
		// Korean stacks particles (에서+부터, 이랑+도): strip repeatedly until none applies or fewer
		// than 2 characters would remain. Each strip shortens the word, so the loop terminates.
		// Verb endings (-한/-된) strip in the same loop and guard: "확인한" -> "확인", "정한" stays.
		// The code-point length is computed once and decremented per strip; tokens over 128 code points are
		// not natural words, so stripping is skipped to keep huge repeated-Hangul input linear.
		let len = astral ? [...word].length : word.length;
		while (len > 2 && len <= 128) {
			const endings = ENDINGS_BY_LAST.get(word.charCodeAt(word.length - 1));
			const ending = endings?.find((e) => len - e.length >= 2 && word.endsWith(e));
			if (ending === undefined) break;
			word = word.slice(0, -ending.length);
			len -= ending.length;
		}
		if ((len < 2 && !isSingleHangulNoun(word)) || STOP_WORDS.has(word)) continue;
		tokens.push(word);
	}
	return tokens;
}

/** Lowercased words of at least two characters, Korean particles stripped, stop words and duplicates removed. */
export function recallTokens(text: string): string[] {
	return [...new Set(recallTermList(text))];
}

function addFileBasename(entities: Set<string>, path: string): void {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot > 0 && FILE_EXT_TAIL.test(name) && /[a-z]/.test(name.slice(0, dot))) {
		entities.add(`file:${name}`);
	}
}

const NON_REPO_SLUGS: Record<string, true> = {
	"and/or": true,
	"client/server": true,
	"dev/prod": true,
	"ios/android": true,
	"frontend/backend": true,
};

function addRepoSlug(entities: Set<string>, rawSlug: string, allowFileExt: boolean): void {
	const slug = rawSlug.replace(/\.git$/, "");
	// Bare `word/word` phrases that are not repositories: slash-joined ordinary words, not owners/repos.
	if (NON_REPO_SLUGS[slug] === true) return;
	const slash = slug.indexOf("/");
	if (slash <= 0) return;
	const owner = slug.slice(0, slash);
	const repo = slug.slice(slash + 1);
	if (owner === "." || owner === ".." || repo === "." || repo === "..") return;
	if (!/[a-z]/.test(owner) || !/[a-z]/.test(repo)) return;
	if (!allowFileExt && FILE_EXT_TAIL.test(repo)) return;
	entities.add(`repo:${slug}`);
}

function eachMatch(re: RegExp, input: string, onMatch: (m: RegExpExecArray) => void): void {
	re.lastIndex = 0;
	for (let m = re.exec(input); m !== null; m = re.exec(input)) {
		onMatch(m);
	}
}

/** Deterministic technical identifiers (`path:`, `file:`, `repo:`, `task:`, `ref:`, `sha:`) extracted without external deps. */
export function recallEntities(text: string): string[] {
	const lower = text.toLowerCase();
	const entities = new Set<string>();

	eachMatch(GITHUB_URL_RE, lower, (m) => {
		if (m[1] !== undefined) addRepoSlug(entities, m[1], true);
		if (m[3] !== undefined) entities.add(`ref:#${m[3]}`);
	});

	// Strip all URLs before bare-text scans so Discord CDN signed params or domains never leak fake paths/SHAs.
	const stripped = lower.replace(ANY_URL_RE, " ");

	eachMatch(REL_PATH_RE, stripped, (m) => {
		const path = m[1];
		if (path === undefined) return;
		entities.add(`path:${path}`);
		addFileBasename(entities, path);
	});

	eachMatch(ABS_PATH_RE, stripped, (m) => {
		const path = m[1];
		if (path === undefined || !/[a-z]/.test(path)) return;
		entities.add(`path:${path}`);
		addFileBasename(entities, path);
	});

	eachMatch(BARE_FILE_RE, stripped, (m) => {
		const file = m[1];
		if (file === undefined) return;
		const dot = file.lastIndexOf(".");
		if (dot > 0 && /[a-z]/.test(file.slice(0, dot))) entities.add(`file:${file}`);
	});

	eachMatch(REPO_SLUG_RE, stripped, (m) => {
		if (m[1] !== undefined) addRepoSlug(entities, m[1], false);
	});

	eachMatch(TASK_ID_RE, stripped, (m) => {
		if (m[1] !== undefined) entities.add(`task:${m[1]}`);
	});

	eachMatch(ISSUE_REF_RE, stripped, (m) => {
		if (m[1] === undefined) return;
		// A `#n` followed by a space is a numbered-list marker, not a PR ref, when the text from
		// line start to the `#` is only a list prefix (`- `, `> `, `* `, `1. `, or nothing). The
		// regex's prefix char (or zero-width `^`) is part of the match, so find the `#` itself.
		// Trade-off: a real PR ref inside a bullet ("- #749 고침") loses its entity too, the same
		// compromise the line-start guard already pins.
		const hashAt = m.index + (m[0].startsWith("#") ? 0 : 1);
		const lineStart = stripped.lastIndexOf("\n", hashAt - 1) + 1;
		const prefix = stripped.slice(lineStart, hashAt);
		if (/^\s*(?:[-*>]|\d+[.)])?\s*$/.test(prefix) && stripped[hashAt + m[1].length] === " ") return;
		entities.add(`ref:${m[1]}`);
	});

	eachMatch(COMMIT_SHA_RE, stripped, (m) => {
		const hex = m[1];
		if (hex !== undefined && /[0-9]/.test(hex) && /[a-f]/.test(hex)) {
			entities.add(`sha:${hex.slice(0, 7)}`);
		}
	});

	return [...entities];
}

/** Strictly positive Lucene-style IDF so small corpora (including n = 1) never turn negative. */
function positiveIdf(n: number, freq: number): number {
	return Math.log(1 + (n - freq + 0.5) / (freq + 0.5));
}

/** Scores candidates with Okapi BM25 over query tokens plus IDF-weighted technical entity matches; ties keep newer first. */
export function scoreRecallCandidates(
	query: string,
	candidates: readonly RecallCandidate[],
	clean: (text: string) => string,
): RankedCandidate[] {
	const n = candidates.length;
	if (n === 0) return [];

	const cleanedQuery = clean(query);
	const queryTokens = recallTokens(cleanedQuery);
	// Past-reference scaffolding words carry no topic: they must not score, or another past question
	// outranks the topical answer on shared scaffolding alone.
	const scoringTokens = queryTokens.filter((token) => QUERY_SCAFFOLD_WORDS[token] !== true);
	const queryEntities = recallEntities(cleanedQuery);
	const queryPaths = queryEntities.filter((entity) => entity.startsWith("path:"));

	const df = new Map<string, number>();
	const entityDf = new Map<string, number>();
	let totalLen = 0;

	// Only what the query holds can score, so a candidate counts just the query's words and entities.
	const wanted = new Set(scoringTokens);
	const docs = candidates.map((candidate) => {
		const cleaned = clean(candidate.text);
		const terms = recallTermList(cleaned);
		totalLen += terms.length;
		const tf = new Map<string, number>();
		for (const term of terms) if (wanted.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
		for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);

		const entities = new Set(queryEntities.length === 0 ? [] : recallEntities(cleaned));
		for (const entity of entities) entityDf.set(entity, (entityDf.get(entity) ?? 0) + 1);

		return { candidate, tf, docLen: terms.length, entities };
	});

	const avgDocLen = Math.max(1, totalLen / n);
	const rareDf = Math.max(2, Math.ceil(0.05 * n));

	const opRefs = autoFollowUpOpRefs(candidates);
	return docs
		.map(({ candidate, tf, docLen, entities }) => {
			let bm25Score = 0;
			let entityScore = 0;
			let sharedRare = 0;
			const norm = 1 - BM25_B + BM25_B * (docLen / avgDocLen);

			for (const token of scoringTokens) {
				const count = tf.get(token) ?? 0;
				if (count === 0) continue;
				const freq = df.get(token) ?? 0;
				bm25Score += positiveIdf(n, freq) * ((count * (BM25_K1 + 1)) / (count + BM25_K1 * norm));
				if (freq <= rareDf) sharedRare += 1;
			}

			// One path mention extracts both `path:X` and `file:<basename>` (recallEntities is unchanged —
			// its test pins both being returned), so count at most one boost per source span: when the
			// doc also holds the query's path, the basename boost is the same mention, not a second one.
			// A basename-only doc still gets its `file:` boost (no query path covers it).
			for (const entity of queryEntities) {
				if (!entities.has(entity)) continue;
				if (entity.startsWith("file:")) {
					const name = entity.slice("file:".length);
					const sameMention = queryPaths.some(
						(path) => path.slice(path.lastIndexOf("/") + 1) === name && entities.has(path),
					);
					if (sameMention) continue;
				}
				const ef = entityDf.get(entity) ?? 0;
				entityScore += ENTITY_BOOST_WEIGHT * positiveIdf(n, ef);
			}

			return { candidate, score: bm25Score + entityScore, bm25Score, entityScore, sharedRare };
		})
		.sort(recallRankComparator(opRefs));
}
