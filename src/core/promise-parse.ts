// Rule-based reading of the follow-up an answer promises ("30분 뒤에 결과 알려드릴게요", "I'll get back to you at 3pm").
// The idea and the rule set follow Cataly's `src/relay/promise/parse.rs` (MIT, https://github.com/vntrevx/Cataly),
// rewritten in TypeScript and cut to what jabbu watches: a one-shot deadline. Repeats ("30분마다") and the end of
// work ("끝나면") are read as nothing, and no model judges a sentence (docs/architecture.md §10).
//
// Pure: the caller passes the instant the answer went out and the bot's zone. Every number and every instant is
// computed here, in code; a sentence needs BOTH a first-person commitment to tell or check and a time, in the same
// sentence. Past tense, questions, offers, negations, conditionals, code, quotes, times in the past and times more
// than a week away promise nothing.
//
// A time is read by what stands around it: after `지난`·`last`·`yesterday`, before a past relative clause or the noun it
// labels (`3시 로그`, `the 3pm error`), in a lookup range, a repeat or a question about duration, it is no deadline.
// A clock belongs to the date its clause names (ISO, `M/D`, `D일`, `N일 뒤`, weekdays, ...); a date that cannot be read,
// two different dates, or a date left in an earlier clause drop the clock instead of moving it to today.
import { wallClock } from "../cron";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A deadline further ahead than this is not a promise to watch. */
const AHEAD_MAX_MS = 7 * DAY_MS;
/** The most promises read from one answer. */
const PER_ANSWER_MAX = 4;

/** One promise read from an answer: the sentence that made it (one line), its ordinal among the answer's sentences, and the deadline (epoch ms). */
export interface FoundPromise {
	said: string;
	sentence: number;
	dueAt: number;
}

// ---- text → sentences -------------------------------------------------------------------------------------------

/** Prose only: fenced and inline code, quote lines (`>`) and quoted words are other people's words, not the speaker's. */
function prose(text: string): string[] {
	const noCode = text.replace(/(```|~~~)[\s\S]*?(\1|$)/g, "\n").replace(/`[^`\n]*`/g, " ");
	const lines: string[] = [];
	for (const raw of noCode.split(/\r?\n/)) {
		if (/^\s*>/.test(raw)) continue;
		const line = raw
			.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』/g, " ")
			.replace(/\*+/g, "")
			.replace(/^\s*(?:[-•]|\d+[.)])\s+/, "")
			.replace(/\ba\.m\./gi, "am")
			.replace(/\bp\.m\./gi, "pm")
			.replace(/[’‘]/g, "'");
		lines.push(line);
	}
	return lines;
}

/** Sentences of one line, cut after `.`, `!`, `?` or `。` that ends a word. */
function sentencesOf(line: string): string[] {
	const out: string[] = [];
	let current = "";
	const chars = [...line];
	for (let i = 0; i < chars.length; i += 1) {
		const c = chars[i] as string;
		current += c;
		const next = chars[i + 1];
		if ((c === "." || c === "!" || c === "?" || c === "。") && (next === undefined || /\s/.test(next))) {
			out.push(current);
			current = "";
		}
	}
	out.push(current);
	return out.map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => s !== "");
}

// ---- the sentence's stance --------------------------------------------------------------------------------------

/** The final consonant index of a Hangul syllable (0 none, 8 ㄹ, 20 ㅆ); `undefined` for any other character. */
function finalOf(c: string | undefined): number | undefined {
	if (c === undefined) return undefined;
	const code = c.codePointAt(0) ?? 0;
	return code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 : undefined;
}

const KO_COMMIT_FORMS = /(?:할|볼|드릴|올릴|알릴|보낼|남길|줄)\s?(?:거예요|거에요|거야|겁니다|것입니다|예정|테니)/;
const KO_INFORM =
	/알려|말씀|보고|확인|공유|전달|연락|체크|점검|살펴|지켜|다시\s?(?:볼|보|올|돌아|들|드)|돌아올|들를|들러|업데이트|결과|소식|안내|리포트|답변|회신/;
const EN_COMMIT = /\b(?:i'll|i will|i'm going to|i am going to|i shall|we'll|we will)\b/;
const EN_INFORM =
	/\b(?:let you know|get back|check back|check in|report back|report|update you|follow up|ping you|circle back|come back|look into|look back|post|send|share|confirm|reply|notify|tell you|message you|revisit|check|verify|review)\b/;

/** Korean `ㄹ게`/`ㄹ께` ("알려드릴게요"), `겠` after a verb of doing ("확인해 보겠습니다") or one of the `ㄹ 거예요` forms. */
function koCommits(sentence: string): boolean {
	if (KO_COMMIT_FORMS.test(sentence)) return true;
	const chars = [...sentence];
	for (let i = 0; i + 1 < chars.length; i += 1) {
		const before = chars[i] as string;
		const at = chars[i + 1] as string;
		const after = chars[i + 2];
		const rieul = finalOf(before) === 8 && !"알될길멀".includes(before);
		const ending = after === undefined || after === "요" || finalOf(after) === undefined;
		if ((at === "게" || at === "께") && rieul && ending) return true;
		if (at === "겠" && "하리보주오가".includes(before)) return true;
	}
	return false;
}

/** The speaker commits to tell or check (a commitment form AND a verb of telling or checking), in either language. */
function commits(sentence: string): boolean {
	return (koCommits(sentence) && KO_INFORM.test(sentence)) || (EN_COMMIT.test(sentence) && EN_INFORM.test(sentence));
}

/** A question or an offer ("원하시면 알려드릴까요", "would you like me to check back in 30 minutes?") promises nothing. */
function asks(sentence: string): boolean {
	return (
		sentence.endsWith("?") ||
		/(?:까요|할까|드릴까|볼까)\s*[.!]*$/.test(sentence) ||
		/원하시면|원하면|원하신다면|필요하시면|필요하면|괜찮으시면|하실래요|할래요/.test(sentence) ||
		/\b(?:want me to|would you like|do you want|shall i|should i|can i|may i)\b|\bif you(?:'d)? (?:like|want)\b/.test(
			sentence,
		) ||
		/^(?:do|does|can|could|would|should|shall|will|may)\b/.test(sentence)
	);
}

/** Phrases that say the speaker will not do it. */
const NEGATIONS = [
	"지 않을",
	"지 않겠",
	"지 않고",
	"못 ",
	"필요 없",
	"필요없",
	"won't",
	"will not",
	"not going to",
	"i'll not",
	"no need",
];

/**
 * What the speaker says it will not do. `안 알려드릴게요` is the standalone adverb (`30분 안에`, `안으로` are
 * not it); `never` and `wouldn't` are the English forms (`don't` stays: `don't worry, I'll let you know` promises).
 */
function negated(sentence: string): boolean {
	return (
		NEGATIONS.some((word) => sentence.includes(word)) ||
		/(?:^|\s)안\s+\S/.test(sentence) ||
		/\b(?:never|wouldn't|not gonna)\b/.test(sentence)
	);
}

/** A condition on the commitment or on the time ("끝나면", "if it fails"): not an unconditional promise. */
function conditional(sentence: string): boolean {
	return (
		/(?:하|되|나|보|오|가|으|다|라|시|없|있|않|못|이)면(?=[\s,.!]|$)|거든(?=[\s,.!]|$)|만약|혹시|경우에/.test(
			sentence,
		) || /\b(?:if|unless|in case|whenever|once|when|as soon as|assuming)\b/.test(sentence)
	);
}

// ---- clauses and the times in them ------------------------------------------------------------------------------

const KO_AFTER =
	/(?:(\d+(?:\.\d+)?|한|두|세|네|다섯|여섯)\s?시간(\s?반)?)?\s?(?:(\d+)\s?분)?\s?(?:정도|쯤|가량)?\s?(후|뒤|안에|안으로|내로|이내|있다가)/g;
const EN_AFTER =
	/\b(?:in|within)\s+(?:about\s+|around\s+|roughly\s+|~\s*)?(\d+(?:\.\d+)?|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|half an?)\s*(?:(minutes?|mins?|m)|(hours?|hrs?|h)(?:\s+(?:and\s+)?(\d+|one|two|three|four|five|six|ten|twelve|fifteen|twenty|thirty|forty)\s*(?:minutes?|mins?|m)|\s+and\s+(a half))?)\b/g;
const KO_HOUR = /(오전|오후|밤|저녁|아침|새벽|낮)?\s?(\d{1,2})\s?시(?!간)(?:\s?(\d{1,2})\s?분|\s?(반))?/g;
/** `9:30`, `3:30 pm`; not the front of `12:30:45` or `12:345`. */
const CLOCK = /(\d{1,2}):(\d{2})(?:\s*(am|pm))?(?!\d|:\d)/g;
const EN_HOUR_AMPM = /(\d{1,2})\s*(am|pm)\b/g;
const SPECIAL_TIME = /자정|정오|\bmidnight\b|\bnoon\b/g;
const JOINTS = [
	" and ",
	" but ",
	" then ",
	" so ",
	"고 ",
	"는데 ",
	"지만 ",
	"며 ",
	"으니 ",
	"으니까 ",
	"어서 ",
	"아서 ",
];

/** Clauses of a sentence: cut at punctuation and common joints, never inside one span of time (`in 1 hour and 30 minutes`). */
function clausesOf(sentence: string): string[] {
	const spans: Array<[number, number]> = [];
	for (const m of sentence.matchAll(EN_AFTER)) spans.push([m.index, m.index + m[0].length]);
	const cuts = new Set<number>([0, sentence.length]);
	for (const [at, c] of [...sentence].entries()) if (c === "," || c === ";" || c === "，") cuts.add(at + 1);
	for (const joint of JOINTS) {
		let from = sentence.indexOf(joint);
		while (from >= 0) {
			// The noun in `보고 오면` is not a clause ending.
			const noun =
				joint === "고 " && sentence[from - 1] === "보" && (from === 1 || /\s/.test(sentence[from - 2] ?? ""));
			if (!noun) cuts.add(from + joint.length);
			from = sentence.indexOf(joint, from + 1);
		}
	}
	let span = 0;
	const ordered = [...cuts]
		.sort((a, b) => a - b)
		.filter((cut) => {
			while ((spans[span]?.[1] ?? Number.POSITIVE_INFINITY) <= cut) span += 1;
			return (spans[span]?.[0] ?? Number.POSITIVE_INFINITY) >= cut;
		});
	const out: string[] = [];
	for (let i = 0; i + 1 < ordered.length; i += 1) {
		const clause = sentence.slice(ordered[i], ordered[i + 1]).trim();
		if (clause !== "") out.push(clause);
	}
	return out;
}

const EN_PAST =
	/\b(?:was|were|did|had|finished|started|ended|completed|posted|sent|ran|ago|yesterday)\b|\b(?:i|we)(?:'ve|\s+have)\s+(?:checked|confirmed|verified|reported|replied|answered|looked|told)\b/;
/** Words that make a time the work's estimate. `완료 예정인 작업` only modifies a noun: `완료 예정이라`·`예정입니다` do not. */
const ESTIMATE = /\beta\b|예상|expected|estimated|projected|(?:종료|완료|끝날|마칠|도착|될)\s?예정(?!인\s)/;

/**
 * Whether a clause's time may be the time of the follow-up, not of a past action or an estimate of the work. Korean
 * puts the verb a time belongs to last, so only the clause's final word dates it (`30분 뒤에 끝났어요`); a past form
 * further back is a modifier (`확인했던 결과를 30분 뒤에 알려드릴게요`).
 */
function timed(clause: string): boolean {
	const chars = [...(clause.split(/\s+/).pop() ?? "")];
	for (let i = 0; i < chars.length; i += 1) {
		const c = chars[i] as string;
		// A past-tense syllable (았/었/했…) dates something that already happened; `끝났나` only asks about it.
		if (finalOf(c) === 20 && c !== "있" && c !== "겠") {
			const next = chars[i + 1];
			if (next !== "나" && !(next === "는" && chars[i + 2] === "지")) return false;
		}
	}
	const commit = EN_COMMIT.exec(clause);
	const head = commit === null ? clause : clause.slice(0, commit.index);
	return !EN_PAST.test(head) && !ESTIMATE.test(clause);
}

const WORDS: Readonly<Record<string, number>> = {
	"": 1,
	a: 1,
	an: 1,
	one: 1,
	한: 1,
	two: 2,
	두: 2,
	three: 3,
	세: 3,
	four: 4,
	네: 4,
	five: 5,
	다섯: 5,
	six: 6,
	여섯: 6,
	ten: 10,
	twelve: 12,
	fifteen: 15,
	twenty: 20,
	thirty: 30,
	forty: 40,
	"half a": 0.5,
	"half an": 0.5,
};

/** A number written in digits or one of the few words above; `undefined` for anything else. */
function amount(word: string | undefined): number | undefined {
	const w = (word ?? "").trim();
	const known = WORDS[w];
	if (known !== undefined) return known;
	const n = Number(w);
	return Number.isFinite(n) ? n : undefined;
}

/** Where a time stands in its clause. */
interface Span {
	start: number;
	end: number;
}

/** Delays the clause names, in ms: `30분 뒤`, `한 시간 반 후`, `in 1 hour and 30 minutes`. */
function delaysIn(clause: string): Array<Span & { ms: number; within: boolean }> {
	const found: Array<Span & { ms: number; within: boolean }> = [];
	for (const m of clause.matchAll(KO_AFTER)) {
		if (m[1] === undefined && m[3] === undefined) continue;
		const hours = m[1] === undefined ? 0 : amount(m[1]);
		const minutes = m[3] === undefined ? 0 : Number(m[3]);
		if (hours === undefined || !Number.isFinite(minutes)) continue;
		found.push({
			start: m.index + m[0].length - m[0].trimStart().length,
			end: m.index + m[0].length,
			ms: hours * HOUR_MS + (m[2] === undefined ? 0 : HOUR_MS / 2) + minutes * MINUTE_MS,
			within: /^(?:안|내로|이내)/.test(m[4] ?? ""),
		});
	}
	for (const m of clause.matchAll(EN_AFTER)) {
		const n = amount(m[1]);
		if (n === undefined) continue;
		const span = { start: m.index, end: m.index + m[0].length, within: m[0].startsWith("within") };
		if (m[3] === undefined) {
			found.push({ ...span, ms: n * MINUTE_MS });
			continue;
		}
		const extra = m[4] === undefined ? 0 : amount(m[4]);
		if (extra === undefined) continue;
		found.push({ ...span, ms: n * HOUR_MS + extra * MINUTE_MS + (m[5] === undefined ? 0 : HOUR_MS / 2) });
	}
	return found.map((d) => ({ ...d, ms: Math.round(d.ms) })).filter((d) => d.ms > 0);
}

type DayPart = "am" | "pm" | "noon" | "night" | "either";

/** A clock reading before it is placed on the calendar. */
interface Clock extends Span {
	hour: number;
	minute: number;
	part: DayPart;
	/** `09:00`, `15:00`: a 24-hour time, not either half of the day. */
	exact: boolean;
	/** `자정`, `midnight`: the end of the day the sentence names, or the next midnight. */
	midnight: boolean;
}

const DAY_PART_WORD = /밤|tonight|오후|저녁|낮|evening|afternoon|오전|아침|새벽|morning/g;

/** The day part a word names; `either` for none. */
function partOfWord(word: string): DayPart {
	if (/밤|tonight/.test(word)) return "night";
	if (/오후|저녁|낮|evening|afternoon/.test(word)) return "pm";
	if (/오전|아침|새벽|morning/.test(word)) return "am";
	return "either";
}

/**
 * The day part of an hour: the word written right in front of it (`오전 9시`), else the nearest one a few characters
 * earlier (`tonight at 10`). A word further back (`저녁에 … 아침 9시`) never overrules the one in front.
 */
function dayPartOf(prefix: string | undefined, before: string): DayPart {
	if (prefix !== undefined && prefix !== "") return partOfWord(prefix);
	const tail = [...before.slice(-24)].slice(-12).join("");
	const words = [...tail.matchAll(DAY_PART_WORD)];
	const last = words[words.length - 1];
	return last === undefined ? "either" : partOfWord(last[0]);
}

/** The number at `[start,end)` stands alone: no letter, digit, `:`, `.` or `+` before it (`v1`, `12:30:45`), no digit after. */
function bounded(text: string, start: number, end: number): boolean {
	const before = text[start - 1];
	const after = text[end];
	return (before === undefined || !/[a-z0-9:.+]/.test(before)) && (after === undefined || !/\d/.test(after));
}

// ---- what the words around a time say about it --------------------------------------------------------------------

/** How far on either side of a time the words about it are looked for. */
const NEAR = 64;

const KO_PAST_BEFORE =
	/(?:지난(?:번|주|달)?|저번(?:주|달)?|최근|과거|직전|어제|어저께|그제|그저께|아까|간밤|어젯밤)(?:의|에)?\s*(?:[월화수목금토일]요일\s*)?(?:(?:오전|오후|밤|저녁|아침|새벽|낮)\s*)?(?:약\s*)?$/;
const EN_PAST_BEFORE =
	/\b(?:(?:last|past|previous|earlier|yesterday(?:'s)?)\s+(?:(?:week|night|morning|afternoon|evening|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\s+)?(?:(?:at|around|about)\s+)?(?:the\s+)?|(?:happened|occurred|received|arrived|deployed|failed|started|posted|sent|logged|raised|crashed)\s+(?:at|around)\s+)$/;
/** A past relative clause on the time: `3시에 발생한 오류`, `30분 안에 들어온 요청`; not `확인한 뒤`. */
const KO_PAST_CLAUSE =
	/^(?:\s?(?:쯤|경|께))?(?:에(?:는|도|서)?)?\s*(?:(?:\S{1,12}(?:에서|에|으로|로)|갑자기)\s+)?(?:(?:발생|배포|실패|완료|게시|시작|종료|요청|접수|수신|전송|생성|실행|기록|감지|보고|확인|등록|머지|반영|수정|업로드|중단|재시작|변경|추가|삭제|호출|응답|처리|적용|릴리스|롤백)(?:한|된|했던|됐던|되었던|하였던)|\S{0,8}(?:았던|었던|였던|했던|됐던|났던)|들어온|올라온|나온|내려온|날아온|온|난|생긴|뜬|찍힌|남긴|터진|죽은|멈춘|끊긴|끝난|올린|돌린|보낸|받은|쌓인|깨진|바뀐|잡힌|걸린|울린|들어간|나간)\s(?!\s|후|뒤|다음|나서|대로)/;
/** A clock that labels the noun after it: `3시 장애`, `9시 배포 결과`; not `3시 배포 전까지`. */
const KO_LABEL =
	/^(?:의|\s)\s*(?:로그|장애|오류|에러|배포|이벤트|알림|알람|경보|회의|미팅|배치|크론|요청|응답|실행|빌드|기록|데이터|트래픽|스냅샷|백업|릴리스|지표|메트릭|리포트|커밋|메시지|이슈|현상|버전|건|스파이크)(?:들)?(?:을|를|은|는|이|가|의|도|만|과|와|부터|에|까지)?(?=\s|$|[.!(,])(?!\s*(?:전|까지))/;
const EN_LABEL =
	/^\s+(?:errors?|logs?|outages?|deploy(?:ments?|s)?|builds?|runs?|incidents?|failures?|alerts?|jobs?|releases?|crash(?:es)?|spikes?|requests?|events?|backups?|batch(?:es)?|cron)\b/;
/** `the 3pm <noun>`: after a determiner, any following word but these is what the time labels. */
const EN_DETERMINED =
	/^\s+(?!(?:today|tomorrow|tonight|sharp|or|and|but|to|so|then|at|on|with|for|kst|utc|gmt|i|we|after|before)\b)[a-z]/;
/** A duration asked about, not waited for: `10분 안에 끝나는지`, `30분 이내로 줄일 수 있는지`. */
const KO_ASKED = /^(?:로|에)?(?:\s+\S+){0,2}?\s+\S*(?:는지|[될할날일]지)/;
/** A calendar date on the record being looked at: `29일 장애 로그를`, `12/20 장애 건을`. */
const KO_DATED_RECORD =
	/^(?:\([월화수목금토일]\)|\s?[월화수목금토일]요일)?(?:의)?\s+(?:[가-힣a-z]{1,10}\s)?(?:로그|장애|오류|에러|데이터|지표|기록|알림|경보|이슈)(?:\s?[가-힣]{1,6})?[을를]\s/;
const KO_WH = /뭔|뭐|무엇|왜|어떻|어떤|어디|언제|누가|몇|얼마/;
const KO_REPEATS = /(?:^|\s)매(?:일|주|월|달|년|시간|시|번|회)(?=$|[\s은는에마,])|(?<!\d\s?(?:초|분|시간))마다/;
const EN_REPEATS =
	/\b(?:every|each)\s+(?:other\s+|\d+\s+)?(?:day|week|month|year|hour|minute|morning|afternoon|evening|night|weekday|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day)s?\b/;

/** The event a delay is counted from (`배포 30분 뒤에`): without one, `30분 뒤` is counted from now. */
const KO_ANCHOR =
	/(?:배포|설치|시작|종료|실행|발생|장애|완료|변경|반영|롤백|업데이트|기동|부팅|호출|요청|접속|로그인)(?:\s?(?:후|뒤|직후))?\s*(?:약\s*)?$/;

/**
 * A time something runs *from* (`3시부터`, `since 9:00`), one that dates a past thing, or one end of a range. A time
 * that is `ahead` of now is never past, whatever follows it (`30분 뒤에 실패한 작업을 다시 확인할게요`), unless it is
 * counted from an event.
 */
function aside(clause: string, { start, end }: Span, ahead: boolean): boolean {
	const before = clause.slice(Math.max(0, start - NEAR), start);
	const after = clause.slice(end, end + NEAR);
	const fromNow = ahead && !KO_ANCHOR.test(before);
	return (
		/^\s*부터/.test(after) ||
		/(?:since|from)\s$/.test(before) ||
		KO_PAST_BEFORE.test(before) ||
		EN_PAST_BEFORE.test(before) ||
		(!fromNow && KO_PAST_CLAUSE.test(after)) ||
		/^\s*(?:yesterday|last night)\b/.test(after) ||
		/^\s*(?:~|사이)|^에서\s*(?:\S+\s*)?\d/.test(after) ||
		/\d[시분]?\s*~\s*$/.test(before) ||
		/\b(?:daily|weekly|monthly|nightly|hourly)\s+(?:at\s+)?$/.test(before) ||
		/^\s*(?:daily|weekly|monthly|nightly)\b(?!\s+[a-z])/.test(after)
	);
}

/** A clock that only labels something: `3시 로그`, `the 3pm error`; not `before the 3pm meeting`, a deadline. */
function labels(clause: string, { start, end }: Span): boolean {
	const before = clause.slice(Math.max(0, start - NEAR), start);
	const after = clause.slice(end, end + NEAR);
	if (KO_LABEL.test(after)) return true;
	if (/\b(?:by|before|until|till)\s+(?:the|that|this|a|an)\s+$/.test(before)) return false;
	if (/\b(?:the|that|this|those|these|a|an)\s+$/.test(before)) return EN_DETERMINED.test(after);
	return !/\b(?:at|by|around|before|until|till)\s+$/.test(before) && EN_LABEL.test(after);
}

/** A delay that measures something else: `within 30 minutes of the crash`, `10분 안에 끝나는지`. */
function measures(clause: string, delay: Span & { within: boolean }): boolean {
	if (!delay.within) return false;
	const after = clause.slice(delay.end, delay.end + NEAR);
	if (/^\s*(?:of|after|before|from(?!\s+now\b)|following)\b/.test(after)) return true;
	const asked = KO_ASKED.exec(after);
	if (asked !== null && !KO_WH.test(asked[0])) return true;
	return /\bwhether\b/.test(clause.slice(Math.max(0, delay.start - NEAR), delay.start));
}

function clocksIn(clause: string): Clock[] {
	const found: Clock[] = [];
	const covered: Array<[number, number]> = [];
	for (const m of clause.matchAll(CLOCK)) {
		const end = m.index + m[0].length;
		covered.push([m.index, end]);
		const hourText = m[1] as string;
		if (!bounded(clause, m.index, m.index + hourText.length)) continue;
		const before = clause.slice(Math.max(0, m.index - NEAR), m.index);
		const part = m[3] === "am" ? "am" : m[3] === "pm" ? "pm" : dayPartOf(undefined, before);
		found.push({
			start: m.index,
			end,
			hour: Number(hourText),
			minute: Number(m[2]),
			part,
			exact: hourText.length === 2 && m[3] === undefined,
			midnight: false,
		});
	}
	for (const m of clause.matchAll(KO_HOUR)) {
		const hourText = m[2] as string;
		const hourAt = m.index + m[0].indexOf(hourText, m[1] === undefined ? 0 : m[1].length);
		if (!bounded(clause, hourAt, hourAt + hourText.length)) continue;
		const minute = m[4] !== undefined ? 30 : m[3] === undefined ? 0 : Number(m[3]);
		found.push({
			start: m.index + m[0].length - m[0].trimStart().length,
			end: m.index + m[0].length,
			hour: Number(hourText),
			minute,
			part: dayPartOf(m[1], clause.slice(Math.max(0, m.index - NEAR), m.index)),
			exact: false,
			midnight: false,
		});
	}
	let next = 0;
	for (const m of clause.matchAll(EN_HOUR_AMPM)) {
		const hourText = m[1] as string;
		while ((covered[next]?.[1] ?? Number.POSITIVE_INFINITY) <= m.index) next += 1;
		if ((covered[next]?.[0] ?? Number.POSITIVE_INFINITY) <= m.index) continue;
		if (!bounded(clause, m.index, m.index + hourText.length)) continue;
		const part = m[2] === "am" ? "am" : "pm";
		const span = { start: m.index, end: m.index + m[0].length };
		found.push({ ...span, hour: Number(hourText), minute: 0, part, exact: false, midnight: false });
	}
	for (const m of clause.matchAll(SPECIAL_TIME)) {
		const midnight = m[0] === "자정" || m[0] === "midnight";
		const span = { start: m.index, end: m.index + m[0].length };
		found.push({ ...span, hour: midnight ? 0 : 12, minute: 0, part: "either", exact: true, midnight });
	}
	return found.filter((c) => c.hour <= 23 && c.minute <= 59);
}

/**
 * Hours of the day a reading can mean. `0시` is midnight whatever the words around it. Without a day part a bare hour is read the way people say it: `12시` is noon,
 * `1시`..`6시` are the afternoon (nobody promises a 3 a.m. report), `7시`..`11시` are either half (the next one wins).
 */
function hoursOf(clock: Clock): number[] {
	const { hour: h, part } = clock;
	if (clock.exact || h > 12 || h === 0) return [h];
	if (part === "pm") return [h < 12 ? h + 12 : 12];
	if (part === "am") return [h === 12 ? 0 : h];
	if (part === "night") return [h === 12 ? 0 : h >= 5 ? h + 12 : h];
	if (h === 12) return [12];
	return h <= 6 ? [h + 12] : [h, h + 12];
}

/**
 * The epoch ms of a wall-clock reading in `zone`; `undefined` when that minute does not exist there (a daylight-saving gap).
 * `Date.UTC` carries day and month overflow, so `day + 1` is the next calendar day.
 */
function zonedInstant(y: number, mo: number, d: number, h: number, mi: number, zone: string): number | undefined {
	const target = Date.UTC(y, mo - 1, d, h, mi);
	let guess = target;
	for (let i = 0; i < 3; i += 1) {
		const w = wallClock(guess, zone);
		const shown = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
		if (shown === target) return guess;
		guess -= shown - target;
	}
	return undefined;
}

const ISO_DATE = /(?<![\w./-])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d|[-/.]\d)/g;
const KO_DATE = /(\d{1,2})\s?월\s?(\d{1,2})\s?일/g;
const EN_DATE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/g;
const EN_DATE_DAY_FIRST =
	/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may(?=\s+at\b|$)|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\b/g;
const SLASH_DATE = /(?<![\w/.#:-])(\d{1,2})\/(\d{1,2})(?![\d/a-z_]|[.-]\w)/g;
/** `1/2 정도`, `3/4 완료`: a share of something, not a date. */
const RATIO_AFTER =
	/^\s?(?:정도|완료|수준|가량|비율|지점|만큼|분량|이상|이하|쯤|단계|통과|성공|실패|남|개|건|명|항목|테스트|%|of\b|done\b|complete|passed|failed|tests?\b)/;
const KO_DAYS_LATER = /(?<![\d.])(?:(\d{1,3})\s?일|(하루|이틀|사흘|나흘))\s?(?:뒤|후)/g;
const KO_DAY_OF_MONTH =
	/(?<![\d./:#-])(\d{1,2})\s?일(?=$|[\s(),.!~]|에|까지|날|부터|쯤|경|은|는)(?!\s?(?:동안|간|안|이내|내|전|정도|연속|만|가량|치|씩|이상|이하|넘|걸|차|째|마다|\d+\s?(?:회|번)))/g;
const EN_DAY_OF_MONTH =
	/\b(?:(?:on|by|until)\s+the\s+(\d{1,2})(?:st|nd|rd|th)|the\s+(\d{1,2})(?:st|nd|rd|th)(?=\s+at\b))(?!\s+(?:floor|attempt|try|page|line|run)\b)/g;
const EN_DAYS_LATER =
	/\bin\s+(\d{1,3}|a|one|two|three|four|five|six|seven)\s+days?\b|\b(\d{1,3}|two|three|four|five|six|seven)\s+days?\s+(?:later|from now)\b/g;
const DAY_AFTER_TOMORROW = /\bday after tomorrow\b/g;
/** Date expressions that name a day this parser cannot work out. */
const UNREADABLE_DATE =
	/글피|(?:다음|담)\s?(?:주말|달|해|날)|주말|내년|월말|월초|연말|연초|이튿날|익일|그날|(?:\d+|한|두|세|네|몇)\s?(?:주일|주|달|개월|년)\s?(?:뒤|후)|(?:일주일|보름|며칠|닷새|엿새|이레)\s?(?:뒤|후|이후)|\d+\s?일\s?이후|\bnext\s+(?:month|year|weekend)\b|\bweekend\b|\bend of (?:the\s+)?(?:week|month|year)\b|\b(?:in|after)\s+(?:\d+|a few|a|one|two|three|four|a couple of)\s+(?:weeks?|months?|years?)\b|\bin a few days\b/g;
const KO_WEEKDAY = /(?:(이번|다음|담)\s?주\s?)?([월화수목금토일])요일/g;
const EN_WEEKDAY = /\b(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g;
const KO_NEXT_WEEK = /(?:다음|담)\s?주/g;
const EN_NEXT_WEEK = /\bnext week\b/g;
const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const KO_WEEKDAYS = "일월화수목금토";
const EN_WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DAY_WORDS: Readonly<Record<string, number>> = { 하루: 1, 이틀: 2, 사흘: 3, 나흘: 4, four: 4, five: 5, seven: 7 };

interface Today {
	year: number;
	month: number;
	day: number;
}

/** Days from today to a calendar date; `undefined` when the month does not have that day (it would roll over). */
function offsetOf(today: Today, year: number, month: number, day: number): number | undefined {
	const at = new Date(Date.UTC(year, month - 1, day));
	if (at.getUTCMonth() !== (((month - 1) % 12) + 12) % 12 || at.getUTCDate() !== day) return undefined;
	return Math.round((at.getTime() - Date.UTC(today.year, today.month - 1, today.day)) / DAY_MS);
}

/** A month and a day without a year: this year's, or next year's once it has passed. */
function monthDay(today: Today, month: number, day: number): number[] {
	for (const year of [today.year, today.year + 1]) {
		const offset = month >= 1 && month <= 12 ? offsetOf(today, year, month, day) : undefined;
		if (offset === undefined) return [];
		if (offset >= 0) return [offset];
	}
	return [];
}

/** A day of the month on its own: this month's while it is ahead, else next month's. */
function dayOfMonth(today: Today, day: number): number[] {
	for (const month of [today.month, today.month + 1]) {
		const offset = offsetOf(today, today.year, month, day);
		if (offset !== undefined && offset >= 0) return [offset];
	}
	return [];
}

/** A bare weekday is the next one (today's too while its time is ahead); `이번 주` / `다음 주` / `next` pick the week. */
function weekdayOffsets(today: Today, weekday: number, week: string | undefined): number[] {
	const mondayBased = (d: number): number => (d + 6) % 7;
	const fromMonday = mondayBased(new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay());
	const ahead = mondayBased(weekday) - fromMonday;
	if (week === "다음" || week === "담") return [ahead + 7];
	if (week === "이번") return [ahead];
	const next = (ahead + 7) % 7;
	return next === 0 ? (week === "next" ? [7] : [0, 7]) : [next];
}

interface ClauseDates {
	/** Days from today of the calendar date the clause names; `[]` unreadable or ambiguous, `undefined` none. */
	named: number[] | undefined;
	/** The day `모레` / `내일` / `오늘` pins when no calendar date is named. */
	pinned: number | undefined;
	/** The date also dates the clauses after this one (`29일에 확인하고 3시에`). */
	governs: boolean;
}

function datesIn(clause: string, today: Today): ClauseDates {
	let named: number[] | undefined;
	let governs = false;
	let rest = clause;
	// Each expression read is blanked, so a later rule never re-reads a part of it.
	const take = (
		rule: RegExp,
		read: (m: string[], after: string, before: string) => number[] | undefined,
		calendar = false,
	): void => {
		rest = rest.replace(rule, (...args: unknown[]) => {
			const all = args.slice(0, -2).map((a) => (typeof a === "string" ? a : ""));
			const at = args[args.length - 2] as number;
			const whole = args[args.length - 1] as string;
			const match = all[0] ?? "";
			const before = whole.slice(Math.max(0, at - NEAR), at);
			const after = whole.slice(at + match.length, at + match.length + NEAR);
			const blank = " ".repeat(match.length);
			// `지난 주말`, `last Friday`: a past date dates what happened, not the follow-up.
			if (KO_PAST_BEFORE.test(before) || EN_PAST_BEFORE.test(before)) return blank;
			if (calendar && KO_DATED_RECORD.test(after)) return blank;
			// `29일 배포 결과를 3시에`: the day of the deploy or of the promise, nobody can tell.
			const days = calendar && KO_LABEL.test(after) ? [] : read(all, after, before);
			if (days === undefined) return blank;
			named = named === undefined ? days : named.filter((day) => days.includes(day));
			const relative = /뒤|후$|글피|다음|^in |next|tomorrow/.test(match) && !/^(?:의|'s)/.test(after);
			const marked = /^(?:on|by) /.test(match) || /^\s*(?:에(?!서)|까지|날|,|$)/.test(after);
			if ((relative || marked) && !(days.length === 1 && days[0] === 0)) governs = true;
			return blank;
		});
	};
	take(
		ISO_DATE,
		(m) => {
			const offset = offsetOf(today, Number(m[1]), Number(m[3]), Number(m[4]));
			return offset === undefined || offset < 0 || Number(m[3]) > 12 ? [] : [offset];
		},
		true,
	);
	take(KO_DATE, (m) => monthDay(today, Number(m[1]), Number(m[2])), true);
	take(EN_DATE, (m) => monthDay(today, EN_MONTHS.indexOf(m[1] as string) + 1, Number(m[2])));
	take(EN_DATE_DAY_FIRST, (m) => monthDay(today, EN_MONTHS.indexOf(m[2] as string) + 1, Number(m[1])));
	take(
		SLASH_DATE,
		(m, after, before) => {
			if (m[0] === "24/7" || RATIO_AFTER.test(after) || /(?:비율|진행률|진척|점수)[은는이가]?\s*$/.test(before))
				return undefined;
			return monthDay(today, Number(m[1]), Number(m[2]));
		},
		true,
	);
	take(UNREADABLE_DATE, () => []);
	take(KO_DAYS_LATER, (m) => [m[1] ? Number(m[1]) : (DAY_WORDS[m[2] as string] ?? Number.NaN)]);
	take(KO_DAY_OF_MONTH, (m) => dayOfMonth(today, Number(m[1])), true);
	take(EN_DAY_OF_MONTH, (m) => dayOfMonth(today, Number(m[1] || m[2])));
	take(EN_DAYS_LATER, (m) => {
		const word = m[1] || (m[2] as string);
		return [DAY_WORDS[word] ?? amount(word) ?? Number.NaN];
	});
	take(DAY_AFTER_TOMORROW, () => [2]);
	let weekdays = 0;
	take(KO_WEEKDAY, (m) => {
		weekdays += 1;
		return weekdayOffsets(today, KO_WEEKDAYS.indexOf(m[2] as string), m[1] || undefined);
	});
	take(EN_WEEKDAY, (m) => {
		weekdays += 1;
		return weekdayOffsets(today, EN_WEEKDAYS.indexOf(m[2] as string), m[1] || undefined);
	});
	take(KO_NEXT_WEEK, () => []);
	if (weekdays === 0) take(EN_NEXT_WEEK, () => []);
	const word = /모레|내일|tomorrow|오늘|today|tonight/g;
	const words = [...rest.matchAll(word)];
	const has = (pattern: RegExp): boolean => words.some((m) => pattern.test(m[0]));
	const pinned = has(/모레/) ? 2 : has(/내일|tomorrow/) ? 1 : has(/오늘|today|tonight/) ? 0 : undefined;
	const carried = words.some(
		(m) => /모레|내일|tomorrow/.test(m[0]) && !/^(?:의|'s)/.test(rest.slice(m.index + m[0].length, m.index + NEAR)),
	);
	return { named, pinned, governs: governs || carried };
}

/** The first instant after `now` a clock reading names on the given days from today. */
function nextOccurrence(clock: Clock, days: number[], today: Today, now: number, zone: string): number | undefined {
	const instants: number[] = [];
	for (const day of days)
		for (const hour of hoursOf(clock)) {
			const at = zonedInstant(today.year, today.month, today.day + day, hour, clock.minute, zone);
			if (at !== undefined && at > now) instants.push(at);
		}
	return instants.length === 0 ? undefined : Math.min(...instants);
}

/** What one clause adds: its deadlines, and whether it leaves a date or a repeat the following clauses inherit. */
interface ClauseDue {
	due: number[];
	governs: boolean;
}

/**
 * The deadlines of one clause: the end of each delay and each wall-clock time it names, in the future and within reach.
 * A named date or weekday pins the day of a clock; `내일` / `tomorrow` / `모레` pin it relative to today; otherwise it is
 * today or tomorrow, unless an earlier clause left a date (`inherited`).
 */
function dueIn(clause: string, inherited: boolean, today: Today, now: number, zone: string): ClauseDue {
	const delays = delaysIn(clause);
	const clocks = clocksIn(clause);
	if (KO_REPEATS.test(clause) || EN_REPEATS.test(clause))
		return { due: [], governs: delays.length === 0 && clocks.length === 0 };
	const { named, pinned, governs } = datesIn(clause, today);
	const instants = delays
		.filter((delay) => !aside(clause, delay, !delay.within) && !measures(clause, delay))
		.map((delay) => now + delay.ms);
	const undated = named === undefined && pinned === undefined && inherited;
	// One reading once: a long clause repeats the same few, and each costs zone arithmetic.
	const readings = new Map<string, Clock>();
	for (const clock of clocks) {
		if (undated || aside(clause, clock, (pinned ?? 0) > 0) || labels(clause, clock)) continue;
		readings.set(`${clock.hour}:${clock.minute}:${clock.part}:${clock.exact}:${clock.midnight}`, clock);
	}
	for (const clock of readings.values()) {
		let days: number[];
		if (named !== undefined) days = clock.midnight ? named.map((day) => day + 1) : named;
		else if (clock.midnight) days = pinned === undefined ? [1, 2] : [pinned + 1];
		else days = pinned === undefined ? [0, 1] : [pinned];
		const at = nextOccurrence(clock, days, today, now, zone);
		if (at !== undefined) instants.push(at);
	}
	return { due: instants.filter((at) => at > now && at - now <= AHEAD_MAX_MS), governs };
}

/**
 * The promises in `text`, an answer that reached the owner at `sentAt` (epoch ms), read in `zone`: at most one per
 * sentence (its earliest deadline) and four per answer, in the order said.
 */
export function findPromises(text: string, sentAt: number, zone: string): FoundPromise[] {
	const found: FoundPromise[] = [];
	const today = wallClock(sentAt, zone);
	let ordinal = -1;
	for (const line of prose(text)) {
		for (const said of sentencesOf(line)) {
			ordinal += 1;
			if (found.length >= PER_ANSWER_MAX) return found;
			const sentence = said.toLowerCase().replace(/(\d{4}-\d\d-\d\d)t(?=\d)/g, "$1 ");
			if (asks(sentence) || negated(sentence) || conditional(sentence) || !commits(sentence)) continue;
			let deadline = Number.POSITIVE_INFINITY;
			let inherited = false;
			for (const clause of clausesOf(sentence).filter(timed)) {
				const { due, governs } = dueIn(clause, inherited, today, sentAt, zone);
				for (const at of due) deadline = Math.min(deadline, at);
				inherited ||= governs;
			}
			if (Number.isFinite(deadline)) found.push({ said, sentence: ordinal, dueAt: deadline });
		}
	}
	return found;
}
