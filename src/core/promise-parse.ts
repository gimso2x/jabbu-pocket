// Rule-based reading of the follow-up an answer promises ("30분 뒤에 결과 알려드릴게요", "I'll get back to you at 3pm").
// The idea and the rule set follow Cataly's `src/relay/promise/parse.rs` (MIT, https://github.com/vntrevx/Cataly),
// rewritten in TypeScript and cut to what jabbu watches: a one-shot deadline. Repeats ("30분마다") and the end of
// work ("끝나면") are read as nothing, and no model judges a sentence (docs/architecture.md §10).
//
// Pure: the caller passes the instant the answer went out and the bot's zone. Every number and every instant is
// computed here, in code; a sentence needs BOTH a first-person commitment to tell or check and a time, in the same
// sentence. Past tense, questions, offers, negations, conditionals, code, quotes, times in the past and times more
// than a week away promise nothing.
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
			const head = sentence.slice(0, from).split(/\s+/).pop();
			if (!(joint === "고 " && head === "보")) cuts.add(from + joint.length);
			from = sentence.indexOf(joint, from + 1);
		}
	}
	const ordered = [...cuts]
		.filter((cut) => !spans.some(([start, end]) => start < cut && cut < end))
		.sort((a, b) => a - b);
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

/** Delays the clause names, in ms: `30분 뒤`, `한 시간 반 후`, `in 1 hour and 30 minutes`. */
function delaysIn(clause: string): number[] {
	const found: number[] = [];
	for (const m of clause.matchAll(KO_AFTER)) {
		if (m[1] === undefined && m[3] === undefined) continue;
		const hours = m[1] === undefined ? 0 : amount(m[1]);
		const minutes = m[3] === undefined ? 0 : Number(m[3]);
		if (hours === undefined || !Number.isFinite(minutes)) continue;
		found.push(hours * HOUR_MS + (m[2] === undefined ? 0 : HOUR_MS / 2) + minutes * MINUTE_MS);
	}
	for (const m of clause.matchAll(EN_AFTER)) {
		const n = amount(m[1]);
		if (n === undefined) continue;
		if (m[3] === undefined) {
			found.push(n * MINUTE_MS);
			continue;
		}
		const extra = m[4] === undefined ? 0 : amount(m[4]);
		if (extra === undefined) continue;
		found.push(n * HOUR_MS + extra * MINUTE_MS + (m[5] === undefined ? 0 : HOUR_MS / 2));
	}
	return found.map(Math.round).filter((delay) => delay > 0);
}

type DayPart = "am" | "pm" | "noon" | "night" | "either";

/** A clock reading before it is placed on the calendar. */
interface Clock {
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
	const tail = [...before].slice(-12).join("");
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

/** A time something runs *from* (`3시부터`, `since 9:00`), or that dates a past action (`3시에 시작한`), is no follow-up time. */
function dated(clause: string, start: number, end: number): boolean {
	const after = clause.slice(end).trimStart();
	if (after.startsWith("부터") || /(?:since|from)\s$/.test(clause.slice(0, start))) return true;
	const past = /^(?:에\s*)?(?:시작한|끝난|올린|돌린|확인한|완료한|보낸|게시한)\s/.exec(after);
	if (past === null) return false;
	return !/^(?:후|뒤|다음|나서)/.test(after.slice(past[0].length).trimStart());
}

function clocksIn(clause: string): Clock[] {
	const found: Clock[] = [];
	const covered: Array<[number, number]> = [];
	for (const m of clause.matchAll(CLOCK)) {
		const end = m.index + m[0].length;
		covered.push([m.index, end]);
		const hourText = m[1] as string;
		if (!bounded(clause, m.index, m.index + hourText.length) || dated(clause, m.index, end)) continue;
		const part = m[3] === "am" ? "am" : m[3] === "pm" ? "pm" : dayPartOf(undefined, clause.slice(0, m.index));
		found.push({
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
		const end = m.index + m[0].length;
		if (!bounded(clause, hourAt, hourAt + hourText.length) || dated(clause, m.index, end)) continue;
		const minute = m[4] !== undefined ? 30 : m[3] === undefined ? 0 : Number(m[3]);
		found.push({
			hour: Number(hourText),
			minute,
			part: dayPartOf(m[1], clause.slice(0, m.index)),
			exact: false,
			midnight: false,
		});
	}
	for (const m of clause.matchAll(EN_HOUR_AMPM)) {
		const hourText = m[1] as string;
		if (covered.some(([start, end]) => start <= m.index && m.index < end)) continue;
		if (!bounded(clause, m.index, m.index + hourText.length) || dated(clause, m.index, m.index + m[0].length)) continue;
		found.push({ hour: Number(hourText), minute: 0, part: m[2] === "am" ? "am" : "pm", exact: false, midnight: false });
	}
	for (const m of clause.matchAll(SPECIAL_TIME)) {
		if (dated(clause, m.index, m.index + m[0].length)) continue;
		const midnight = m[0] === "자정" || m[0] === "midnight";
		found.push({ hour: midnight ? 0 : 12, minute: 0, part: "either", exact: true, midnight });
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

const KO_DATE = /(\d{1,2})\s?월\s?(\d{1,2})\s?일/;
const KO_WEEKDAY = /(?:(이번|다음|담)\s?주\s?)?([월화수목금토일])요일/;
const EN_WEEKDAY = /\b(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/;
const EN_DATE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/;
const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const KO_WEEKDAYS = "일월화수목금토";
const EN_WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/**
 * The calendar days from today a clause names outright (`12월 25일`, `다음 주 월요일`, `on friday`), `[]` when it names
 * one that cannot be read (`2월 30일`), `undefined` when it names none. A bare weekday is the next one (today's
 * too while its time is ahead, so today and a week on are both offered); `이번 주` / `다음 주` / `next` pick the
 * calendar week.
 */
function namedDays(clause: string, today: { year: number; month: number; day: number }): number[] | undefined {
	const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
	const date = KO_DATE.exec(clause) ?? EN_DATE.exec(clause);
	if (date !== null) {
		const monthText = date[1] as string;
		const month = EN_MONTHS.includes(monthText) ? EN_MONTHS.indexOf(monthText) + 1 : Number(monthText);
		const day = Number(date[2]);
		for (const year of [today.year, today.year + 1]) {
			const at = new Date(Date.UTC(year, month - 1, day));
			// A day the month does not have rolls over into the next one: not a date.
			if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return [];
			const offset = Math.round((at.getTime() - todayUtc) / DAY_MS);
			if (offset >= 0) return [offset];
		}
		return [];
	}
	const korean = KO_WEEKDAY.exec(clause);
	const english = korean === null ? EN_WEEKDAY.exec(clause) : null;
	if (korean === null && english === null) return undefined;
	const weekday =
		korean !== null ? KO_WEEKDAYS.indexOf(korean[2] as string) : EN_WEEKDAYS.indexOf(english?.[2] as string);
	const week = korean !== null ? korean[1] : english?.[1];
	const mondayBased = (d: number): number => (d + 6) % 7;
	const fromMonday = mondayBased(new Date(todayUtc).getUTCDay());
	const ahead = mondayBased(weekday) - fromMonday;
	if (week === "다음" || week === "담") return [ahead + 7];
	if (week === "이번") return [ahead];
	const next = (ahead + 7) % 7;
	return next === 0 ? (week === "next" ? [7] : [0, 7]) : [next];
}

/**
 * The first instant after `now` a clock reading names: a named date or weekday pins the day; `내일` / `tomorrow` /
 * `모레` pin it relative to today; otherwise it is today or tomorrow.
 */
function nextOccurrence(clock: Clock, clause: string, now: number, zone: string): number | undefined {
	const today = wallClock(now, zone);
	const named = namedDays(clause, today);
	const pinned = /모레/.test(clause)
		? 2
		: /내일|tomorrow/.test(clause)
			? 1
			: /오늘|today|tonight/.test(clause)
				? 0
				: undefined;
	let days: number[];
	if (named !== undefined) days = clock.midnight ? named.map((day) => day + 1) : named;
	else if (clock.midnight) days = pinned === undefined ? [1, 2] : [pinned + 1];
	else days = pinned === undefined ? [0, 1] : [pinned];
	const instants: number[] = [];
	for (const day of days)
		for (const hour of hoursOf(clock)) {
			const at = zonedInstant(today.year, today.month, today.day + day, hour, clock.minute, zone);
			if (at !== undefined && at > now) instants.push(at);
		}
	return instants.length === 0 ? undefined : Math.min(...instants);
}

/** The deadlines of one clause: the end of each delay and each wall-clock time it names, in the future and within reach. */
function dueIn(clause: string, now: number, zone: string): number[] {
	const instants = [
		...delaysIn(clause).map((delay) => now + delay),
		...clocksIn(clause).flatMap((clock) => nextOccurrence(clock, clause, now, zone) ?? []),
	];
	return instants.filter((at) => at > now && at - now <= AHEAD_MAX_MS);
}

/**
 * The promises in `text`, an answer that reached the owner at `sentAt` (epoch ms), read in `zone`: at most one per
 * sentence (its earliest deadline) and four per answer, in the order said.
 */
export function findPromises(text: string, sentAt: number, zone: string): FoundPromise[] {
	const found: FoundPromise[] = [];
	let ordinal = -1;
	for (const line of prose(text)) {
		for (const said of sentencesOf(line)) {
			ordinal += 1;
			if (found.length >= PER_ANSWER_MAX) return found;
			const sentence = said.toLowerCase();
			if (asks(sentence) || negated(sentence) || conditional(sentence) || !commits(sentence)) continue;
			const deadlines = clausesOf(sentence)
				.filter(timed)
				.flatMap((clause) => dueIn(clause, sentAt, zone));
			if (deadlines.length > 0) found.push({ said, sentence: ordinal, dueAt: Math.min(...deadlines) });
		}
	}
	return found;
}
