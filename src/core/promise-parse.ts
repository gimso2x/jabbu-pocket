// Rule-based reading of the follow-up an answer promises ("30분 뒤에 결과 알려드릴게요", "I'll get back to you at 3pm").
// The idea follows Cataly's `src/relay/promise/parse.rs` (MIT, https://github.com/vntrevx/Cataly), rewritten in
// TypeScript and cut to what jabbu watches: a one-shot deadline. No model judges a sentence (docs/architecture.md §10).
//
// Pure: the caller passes the instant the answer went out and the bot's zone. Waking a conversation for nothing is worse
// than missing a promise, so only one closed shape is read and everything else is dropped. In one sentence:
//   1. the speaker's own promise to tell or to look again (`KO_PROMISE`, `EN_PROMISE`),
//   2. a deadline written out in full (`KO_DUE`, `EN_DUE`): a delay, or a clock time with its date and its particle,
//   3. the deadline bound to that promise: Korean at the head of the clause or right before the promise, English right
//      after the promise or at the head of the clause.
// Questions, offers, negations, conditions, code and quotes promise nothing. To read one more wording, add it to one of
// the closed lists.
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

// ---- a written-out deadline ---------------------------------------------------------------------------------------

type DayPart = "am" | "pm" | "night" | "either";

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

const KO_UNIT_DAYS = String.raw`(?:\d{1,3}\s?일|하루|이틀|사흘|나흘)\s?(?:뒤|후)`;
const KO_DELAY = String.raw`(?:(?:약|대략|한)\s)?(?:${KO_UNIT_DAYS}|(?:(?:\d+(?:\.\d+)?|한|두|세|네|다섯|여섯)\s?시간(?:\s?반|\s?\d+\s?분)?|\d+\s?분)\s?(?:정도|쯤|가량)?\s?(?:뒤|후))(?:쯤)?(?:에)?`;
const KO_DAY = String.raw`(?:오늘|내일|모레|${KO_UNIT_DAYS}|(?:(?:이번|다음|담)\s?주\s?)?[월화수목금토일]요일|\d{4}([-/.])\d{1,2}\1\d{1,2}|\d{1,2}\s?월\s?\d{1,2}\s?일|\d{1,2}/\d{1,2}|\d{1,2}\s?일)(?:\s?\([월화수목금토일]\)|\s[월화수목금토일]요일)?(?:은|에)?`;
const KO_CLOCK = String.raw`(?:(?:오전|오후|밤|저녁|아침|새벽|낮)\s?)?(?:\d{1,2}\s?시(?!간)(?:\s?\d{1,2}\s?분|\s?반)?|\d{1,2}:\d{2}(?:\s?[ap]m)?|\d{1,2}\s?[ap]m|자정|정오)`;
/** Every Korean deadline: a delay, or a clock time that carries `에`, `까지` or `쯤`. */
const KO_DUE = new RegExp(
	String.raw`(?<![^\s(])(?:(?:${KO_DAY}\s)?${KO_CLOCK}\s?(?:쯤에|에|까지|쯤)|${KO_DELAY})는?(?=[\s,]|$)`,
	"g",
);

const EN_COUNT = String.raw`(?:\d+(?:\.\d+)?|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|half an?)`;
const EN_DELAY = String.raw`in (?:(?:about|around|roughly) )?${EN_COUNT}\s?(?:minutes?|mins?|m|hours?|hrs?|h|days?)(?: and a half|(?: and)? ${EN_COUNT}\s?(?:minutes?|mins?|m))?(?: from now)?`;
const EN_MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const EN_DAY = String.raw`(?:today|tonight|(?:the )?day after tomorrow|tomorrow(?: (?:morning|afternoon|evening|night))?|(?:on )?(?:next |this )?(?:sun|mon|tues|wednes|thurs|fri|satur)day|in ${EN_COUNT} days?|(?:on )?(?:\d{4}-\d{1,2}-\d{1,2}|${EN_MONTH}\.? \d{1,2}(?:st|nd|rd|th)?|\d{1,2}(?:st|nd|rd|th)? ${EN_MONTH}|the \d{1,2}(?:st|nd|rd|th)))`;
const EN_CLOCK = String.raw`(?:at|by) (?:(?:about|around) )?(?:\d{1,2}(?::\d{2})?\s?[ap]m|\d{1,2}:\d{2}|noon|midnight)`;
/** Every English deadline: `in N …`, or `at`/`by` a clock time with its date on either side. */
const EN_DUE = String.raw`(?:${EN_DAY},? ${EN_CLOCK}|${EN_CLOCK}(?: ${EN_DAY})?|${EN_DELAY})(?![\w:'-])`;

const WORDS: Readonly<Record<string, number>> = {
	a: 1,
	an: 1,
	one: 1,
	한: 1,
	하루: 1,
	two: 2,
	두: 2,
	이틀: 2,
	three: 3,
	세: 3,
	사흘: 3,
	four: 4,
	네: 4,
	나흘: 4,
	five: 5,
	다섯: 5,
	여섯: 6,
	ten: 10,
	fifteen: 15,
	twenty: 20,
	thirty: 30,
	forty: 40,
	"half a": 0.5,
	"half an": 0.5,
};
const COUNT = String.raw`(\d+(?:\.\d+)?|half an?|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|한|두|세|네|다섯|여섯)`;
const DAYS = new RegExp(String.raw`(?:^|\s)${COUNT}\s?(?:일\s?(?:뒤|후)|days?\b)|(하루|이틀|사흘|나흘)\s?(?:뒤|후)`);
const HOURS = new RegExp(String.raw`(?:^|\s)${COUNT}\s?(?:시간(\s?반)?|(?:hours?|hrs?|h)\b( and a half)?)`);
const MINUTES = new RegExp(String.raw`(?:^|\s|시간)${COUNT}\s?(?:분|(?:minutes?|mins?|m)\b)`);

const amount = (word: string | undefined): number => (word === undefined ? 0 : (WORDS[word] ?? Number(word)));

/** The length of a written delay in ms; `NaN` when a number in it cannot be read. */
function delayOf(text: string): number {
	const days = DAYS.exec(text);
	const hours = HOURS.exec(text);
	const half = hours?.[2] ?? hours?.[3];
	const dayAndHalf = /days? and a half/.test(text) ? 0.5 : 0;
	return Math.round(
		(amount(days?.[1] ?? days?.[2]) + dayAndHalf) * DAY_MS +
			(amount(hours?.[1]) + (half === undefined ? 0 : 0.5)) * HOUR_MS +
			amount(MINUTES.exec(text)?.[1]) * MINUTE_MS,
	);
}

/** The day part a written time names; `either` for none. */
function dayPartOf(text: string): DayPart {
	if (/밤|tonight|night/.test(text)) return "night";
	if (/오후|저녁|낮|evening|afternoon|pm/.test(text)) return "pm";
	return /오전|아침|새벽|morning|am/.test(text) ? "am" : "either";
}

/** The clock time of a written deadline; `undefined` for an hour the day does not have. */
function clockOf(text: string): Clock | undefined {
	const midnight = /자정|midnight/.test(text);
	if (midnight || /정오|noon\b/.test(text.replace("afternoon", "")))
		return { hour: midnight ? 0 : 12, minute: 0, part: "either", exact: true, midnight };
	const m = /(\d{1,2})(?::(\d{2})|\s?시(?:\s?(\d{1,2})\s?분|\s?(반))?|(?=\s?[ap]m))/.exec(text);
	if (m === null) return undefined;
	const hour = Number(m[1]);
	const minute = m[4] === undefined ? Number(m[2] ?? m[3] ?? 0) : 30;
	const half = /\d\s?([ap]m)/.exec(text)?.[1];
	const part = half === "am" || half === "pm" ? half : dayPartOf(text);
	const exact = m[2] !== undefined && (m[1] as string).length === 2 && half === undefined;
	return hour <= 23 && minute <= 59 ? { hour, minute, part, exact, midnight: false } : undefined;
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

const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const KO_WEEKDAYS = "일월화수목금토";
const EN_WEEKDAYS = ["sun", "mon", "tues", "wednes", "thurs", "fri", "satur"];
/** One written day, and how it is counted from today; `sure` when the words cannot mean a day that has passed. */
const DAY_READINGS: ReadonlyArray<{ rule: RegExp; sure?: true; read: (m: string[], today: Today) => number[] }> = [
	{
		rule: /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/,
		sure: true,
		read: (m, today) => {
			const offset = Number(m[2]) > 12 ? undefined : offsetOf(today, Number(m[1]), Number(m[2]), Number(m[3]));
			return offset === undefined ? [] : [offset];
		},
	},
	{
		rule: /(?<![\d/])(\d{1,2})(?:\s?월\s?|\/)(\d{1,2})(?!\d)/,
		read: (m, today) => monthDay(today, Number(m[1]), Number(m[2])),
	},
	{
		rule: new RegExp(String.raw`\b(${EN_MONTH})\.? (\d{1,2})`),
		read: (m, today) => monthDay(today, EN_MONTHS.indexOf((m[1] as string).slice(0, 3)) + 1, Number(m[2])),
	},
	{
		rule: new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)? (${EN_MONTH})`),
		read: (m, today) => monthDay(today, EN_MONTHS.indexOf((m[2] as string).slice(0, 3)) + 1, Number(m[1])),
	},
	{ rule: DAYS, sure: true, read: (m) => [amount(m[1] || m[2])] },
	{
		rule: /^(\d{1,2})\s?일(?!\s?(?:뒤|후))|the (\d{1,2})(?:st|nd|rd|th)/,
		read: (m, today) => dayOfMonth(today, Number(m[1] || m[2])),
	},
	{ rule: /모레|day after tomorrow/, sure: true, read: () => [2] },
	{ rule: /내일|(?<!after )tomorrow/, sure: true, read: () => [1] },
	{ rule: /오늘|today|tonight/, read: () => [0] },
	{
		rule: /(?:(이번|다음|담)\s?주\s?)?(?:([월화수목금토일])요일|\(([월화수목금토일])\))/,
		read: (m, today) => weekdayOffsets(today, KO_WEEKDAYS.indexOf((m[2] || m[3]) as string), m[1] || undefined),
	},
	{
		rule: /(next |this )?(sun|mon|tues|wednes|thurs|fri|satur)day/,
		read: (m, today) => weekdayOffsets(today, EN_WEEKDAYS.indexOf(m[2] as string), m[1]?.trim()),
	},
];

/** What a written deadline says before the zone places it: `ahead` when its words cannot mean a time already past. */
interface Due {
	delay?: number;
	days?: number[];
	ahead: boolean;
	text: string;
}

function dueOf(text: string, today: Today): Due {
	if (!new RegExp(`${KO_CLOCK}|${EN_CLOCK}`).test(text)) return { delay: delayOf(text), ahead: true, text };
	let days: number[] | undefined;
	let ahead = false;
	for (const { rule, sure, read } of DAY_READINGS) {
		const m = rule.exec(text);
		if (m === null) continue;
		const named = read([...m], today);
		// Two names of one day (`29일 화요일`) must agree.
		days = days === undefined ? named : days.filter((day) => named.includes(day));
		ahead ||= sure === true;
	}
	return { days, ahead, text };
}

/** The instant of a deadline said at `now`; `undefined` when it is past, too far ahead or not on the calendar. */
function instantOf(due: Due, today: Today, now: number, zone: string): number | undefined {
	let at: number | undefined;
	if (due.delay !== undefined) at = now + due.delay;
	else {
		const clock = clockOf(due.text);
		if (clock === undefined) return undefined;
		const days = due.days ?? [0, 1];
		at = nextOccurrence(clock, clock.midnight ? days.map((day) => day + 1) : days, today, now, zone);
	}
	return at !== undefined && at > now && at - now <= AHEAD_MAX_MS ? at : undefined;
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

// ---- the promise and what binds a deadline to it ------------------------------------------------------------------

/** How far from a promise its deadline may stand; also keeps a long answer linear. */
const REACH = 160;

/** The Korean promises read: telling, answering, reporting, looking again. `예정`·`거예요`·`겁니다` only with `드리-`. */
const KO_PROMISE = new RegExp(
	[
		"(?<![가-힣a-z])(?:",
		String.raw`(?:알려|말해|답해)\s?(?:줄|주겠|드릴|드리겠)|알릴|알리겠|말씀\s?(?:드릴|드리겠)|답할|답하겠|답\s?(?:드릴|드리겠)`,
		String.raw`|(?:재확인|확인|체크|점검|보고|공유|전달|안내|연락|회신|답변|업데이트)(?:할|하겠|\s?드릴|\s?드리겠|해\s?(?:줄|주겠|드릴|드리겠|볼|보겠))`,
		String.raw`|살펴\s?(?:볼|보겠)|지켜\s?(?:볼|보겠)|(?:다시|한\s?번\s?더)\s?(?:볼|보겠|올|오겠)|돌아\s?(?:올|오겠)`,
		")",
		String.raw`(?:(?<=[가-힣](?<!겠))[게께]요?|(?<=겠)(?:습니다|어요|다)|(?<=드릴)\s?(예정(?:입니다|이에요|이다)|거예요|거에요|겁니다|것입니다))(?![가-힣])`,
	].join(""),
	"g",
);
/** The English promises read, after `I'll` / `I will`, on their own or as the last of the things to do (`… and`). */
const EN_TELL =
	"(?:let you know|get back(?: to you)?|update you|report back(?: to you)?|report|tell you|notify you|message you|ping you|reply|answer|confirm|follow up|circle back|come back|check back|check in|check again|look again|take another look|revisit)";
const EN_PROMISE = new RegExp(
	String.raw`\b(?:i'll|i will) (?:(?:also|then) )?(?:[^,;]{1,80}? and (?:then )?)?${EN_TELL}\b`,
	"g",
);

/** A letter or word every promise above has: most sentences have none, and are read no further. */
const MAY_PROMISE = /[게께겠]|드릴|i'll|i will/;

/** Words a clause may open with, and the punctuation, before a deadline at its head. */
const OPENERS =
	/(?:^|\s)(?:그럼|그러면|그리고|그래서|그런데|그러니|다만|대신|또|또한|일단|우선|먼저|이제|네|넵|늦어도|아마|제가|내가|저는|저도|저희가|and|but|so|then|ok|okay|sure)$/;
const OPENING_MARK = /(?:^|[,;:—–()→\p{Extended_Pictographic}]|\s-)[^\p{L}\p{N}]*$/u;
/** Endings that close the clause before: `확인해서 …`, `어렵지만 …`; `서` is not the particle of `서버에서`·`담당자께서`. */
const JOINTS = /(?:지만|는데|은데|인데|니|니까|며|이라|(?<![에께])서|고)$/;
/** What a word right before a mid-clause deadline ends in: the topic, the object, the place, or the question (`끝났는지`). */
const KO_ARGUMENT = /[가-힣a-z\d)](?:은|(?<!또)는|을|를|도|만|에|에서|로|(?<!까)지)$/;
/** Between a mid-clause deadline and its promise: only how it is looked at again and what is told. */
const KO_NEAR_PROMISE =
	/^,?\s*(?:(?:(?:다시|한번|한 번|더|이어서|직접|꼭|바로|같이|함께|최종|제가|내가)|(?:최종\s?)?(?:결과|상태|상황|내용|소식|현황|원인|진행 상황)(?:를|을|도|만)?|(?:재확인|확인|점검|체크|정리|검토|비교|분석|요약|측정|취합)(?:하고|해서|해|해\s?보고|(?:한)? (?:뒤|후|다음)에?))\s+)*$/;
/**
 * Another day than the one the deadline names: a clock time without a date is not moved off it to today. `N일` and `M/D`
 * are a day only with a date's mark, a comma or a topic after them, else a span and a ratio (`30일 보관`, `3/4`).
 */
const OTHER_DAY = new RegExp(
	[
		String.raw`내일|모레|글피|주말|내년|월말|월초|연말|연초|익일|그날|(?:다음|담)\s?(?:주|달|해|날)|[월화수목금토일]요일`,
		String.raw`(?:\d\s?(?:일|주|주일|달|개월|년)|하루|이틀|사흘|나흘|닷새|엿새|이레|일주일|보름|며칠|[한두세네몇]\s?(?:주|달|해))\s?(?:뒤|후)`,
		String.raw`\d\s?월\s?\d|\d{4}[-/.]\d|\d일(?:[에까날은,(]|$|\s(?:배포|장애|릴리스|회의|점검)|\s\S+[은는]\s?)|\d\/\d{1,2}(?:\s?[에까(]|$|\s\S+[은는]\s?)|^\d{1,2}\/\d{1,2},`,
		String.raw`\b(?!today)${EN_DAY}|\b(?:weekend|next (?:week|month|year)|end of (?:the )?(?:week|month|year)|in (?:${EN_COUNT}|a few) (?:days|weeks?|months?|years?)|(?:on|by) \d{1,2}\/\d{1,2})\b`,
	].join("|"),
);
const OTHER_CLOCK = /\d\s?시(?!간)|\d:\d\d|\d\s?[ap]m\b|자정|정오/;
/** A time zone of its own: the clock is read in the bot's. */
const ZONE_NAME = "(?:utc|gmt|[pecm][sd]?t|[a-z]+ time)";
const OTHER_ZONE = new RegExp(String.raw`(?:시간|기준)으로|\b${ZONE_NAME}\b`);
/** What a delay after it is counted from (`끝난 뒤, 30분 뒤에`, `승인하시는 대로 30분 뒤에`): not from now. */
const FROM_EVENT = /(?:대로|\s(?:뒤|후|다음)에?|\s시에?는?),?$/;
/** Someone else's telling, whatever its ending. */
const OTHERS = /(?:팀|담당자)(?:[은는도]|에서|께서)\s/;
const EVERY = /(?:^|\s)(?:매(?:일|주|월|달|년|시간|시|번|회)|(?:every|each)(?: \w+){1,2}|daily|weekly),?$/;

/** A past-tense syllable (았·었·했…): the final consonant ㅆ, but for `있` and `겠`. */
function pastAt(word: string, at: number): boolean {
	const code = word.charCodeAt(at);
	return code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 === 20 && !"있겠".includes(word[at] as string);
}

/** Endings of a verb that tells which thing (`올라온`, `죽은`, `난`, `도는`), by their last syllable. */
const MODIFIER =
	/(?:[된난온던는은운친긴린킨힌낸뜬뀐춘꾼눈]|(?<!사)진|(?<![권제기])한|(?<!모)든|(?<!다)른|(?<![기수])준|[하주내]신|[어나아]간|[쌓보쓰묶섞]인|^[연단쓴튼푼깬])$/;

/** Whether the deadline after `before` opens its clause. A delay after `하고` or `5시에 시작해서` counts from that event, not from now. */
function atHead(before: string, delayed: boolean): boolean {
	const text = before.trimEnd();
	const words = text.replace(/,$/, "");
	if (delayed && JOINTS.test(words) && !pastAt(words, words.length - 2)) {
		if (OTHER_CLOCK.test(words) || OTHER_DAY.test(words) || /(?<!이)고$/.test(words)) return false;
	}
	return OPENING_MARK.test(text) || OPENERS.test(text) || JOINTS.test(words);
}

/** Whether the words between a deadline at the head and the promise are only the speaker's things to do by then. */
function onlyTasks(between: string, ahead: boolean): boolean {
	if (/[;:—–]|(?<![고서]),/.test(between.replace(/^,/, "")) || OTHER_CLOCK.test(between)) return false;
	// `1시간 지켜본 뒤`: something after the deadline.
	if (/\d\s?(?:시간|분)\s/.test(between)) return false;
	const words = between.split(/[\s,]+/).filter((word) => word !== "");
	let subject = false;
	for (const [at, word] of words.entries()) {
		const asked = /(?:지|지를|지도)$/.test(word);
		if (
			/(?:니다|어요|아요|해요|예요|에요|하니|되니|나니|으니|니까|는데|은데|지만|으며|하며|이라|되고|돼서|되어|끝나고|끝나서|같고|할|될|날|있을|도록|되게|지금)$/.test(
				word,
			)
		)
			return false;
		if (!asked && [...word].some((_, i) => pastAt(word, i))) return false;
		if (!ahead && word !== "한" && MODIFIER.test(word) && !/^(?:뒤|후|다음)/.test(words[at + 1] ?? "")) return false;
		if (asked) subject = false;
		else if (/.(?:[이가]|께서)$/.test(word) && !/^(?:제가|내가|저희가|우리가|같이|없이|많이|추가|평가)$/.test(word))
			subject = true;
	}
	return !subject;
}

/** The deadline a Korean promise names, or `undefined`. `before` is what the sentence says up to the promise. */
function koDue(before: string, scheduled: boolean, today: Today): Due | undefined {
	// `모니터는 … 알려드릴 예정입니다`: a plan may be anyone's, so no word but `결과는` may be its subject.
	if (scheduled && /(?<!결과)(?:[이가은는]|[에께]서)\s/.test(before)) return undefined;
	const last = [...before.matchAll(KO_DUE)].pop();
	if (last === undefined) return undefined;
	const lead = before.slice(0, last.index).trimEnd();
	const between = before.slice(last.index + last[0].length);
	const due = dueOf(last[0], today);
	if (EVERY.test(lead) || EVERY.test(between.trimEnd()) || OTHER_DAY.test(between) || OTHERS.test(before))
		return undefined;
	if (
		due.delay === undefined
			? OTHER_ZONE.test(lead) || (due.days === undefined && OTHER_DAY.test(lead))
			: FROM_EVENT.test(lead)
	)
		return undefined;
	if (atHead(lead, due.delay !== undefined)) return onlyTasks(between, due.ahead) ? due : undefined;
	return KO_ARGUMENT.test(lead) && KO_NEAR_PROMISE.test(between) ? due : undefined;
}

/** `with the results`, `about the deploy`: the one phrase allowed between an English promise and its deadline. */
const EN_ABOUT = String.raw`(?: (?:with|about)(?: (?!(?:that|which|who|when|from|at|by|in|on|sent|ran)\b|\w+ed\b)[\w'#/-]+){1,4}?)?`;
const EN_AFTER = new RegExp(
	String.raw`^${EN_ABOUT} (${EN_DUE})(?!,? (?:every|each|daily|weekly|${EN_DAY}|${ZONE_NAME})\b)(?=\s*(?:$|[.,;!)—–]|(?:with|about|and|but|so|then|or so|either way|at the latest|sharp|how|what|whether)\b))`,
);
const EN_BEFORE = new RegExp(String.raw`(?:^|\s)(${EN_DUE}),?\s*$`);

/** The deadline an English promise names right after it, else at the head of its clause. */
function enDue(before: string, promise: string, after: string, today: Today): Due | undefined {
	const next = EN_AFTER.exec(after);
	const head = next === null ? EN_BEFORE.exec(before) : null;
	const text = next?.[1] ?? head?.[1];
	if (text === undefined) return undefined;
	const lead = head === null ? before : before.slice(0, head.index).trimEnd();
	const due = dueOf(text, today);
	const said = `${lead} ${promise}`;
	if (EVERY.test(lead) || ((due.days ?? due.delay) === undefined && OTHER_DAY.test(said))) return undefined;
	// `I'll deploy at 5pm and report back in 30 minutes`: counted from the deploy.
	if (due.delay !== undefined && (OTHER_DAY.test(promise) || /\b(?:at|by|until) \d/.test(promise))) return undefined;
	return head === null || lead === "" || atHead(lead, false) ? due : undefined;
}

/** The words up to `at`, from `from` on and no further back than {@link REACH}; the letter keeps a cut from looking like a head. */
function wordsBefore(sentence: string, from: number, at: number): string {
	const start = at - REACH;
	return start > from ? `x${sentence.slice(start, at)}` : sentence.slice(from, at);
}

/** Every deadline the sentence promises something by. */
function* duesOf(sentence: string, today: Today): Generator<Due> {
	let from = 0;
	for (const m of sentence.matchAll(KO_PROMISE)) {
		const due = koDue(wordsBefore(sentence, from, m.index), m[1] !== undefined, today);
		if (due !== undefined) yield due;
		from = m.index + m[0].length;
	}
	for (const m of sentence.matchAll(EN_PROMISE)) {
		const end = m.index + m[0].length;
		const due = enDue(wordsBefore(sentence, 0, m.index), m[0], sentence.slice(end, end + REACH), today);
		if (due !== undefined) yield due;
	}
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
			if (!MAY_PROMISE.test(sentence)) continue;
			if (asks(sentence) || negated(sentence) || conditional(sentence)) continue;
			// One wording once: a long sentence repeats the same few, and each costs zone arithmetic.
			const instants = new Map<string, number | undefined>();
			for (const due of duesOf(sentence, today))
				if (!instants.has(due.text)) instants.set(due.text, instantOf(due, today, sentAt, zone));
			const dueAt = Math.min(...[...instants.values()].filter((at) => at !== undefined));
			if (Number.isFinite(dueAt)) found.push({ said, sentence: ordinal, dueAt });
		}
	}
	return found;
}
