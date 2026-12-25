import { describe, expect, test } from "bun:test";
import { findPromises } from "../src/core/promise-parse";

// The follow-up an answer promises, read by rules: both languages, relative and wall-clock times, across midnight and
// DST; and the sentences that look like a promise and are not.
const ZONE = "Asia/Seoul";
/** 2026-12-16 14:00 in Seoul. */
const NOW = Date.parse("2026-12-16T14:00:00+09:00");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const seoul = (iso: string): number => Date.parse(`${iso}:00+09:00`);
const dues = (text: string, now = NOW, zone = ZONE): number[] => findPromises(text, now, zone).map((p) => p.dueAt);

describe("a promise is a commitment and a time in one sentence", () => {
	test.each([
		["30분 뒤에 결과 알려드릴게요", NOW + 30 * MIN],
		["30분 후에 다시 확인할게요.", NOW + 30 * MIN],
		["1시간 30분 뒤에 보고드리겠습니다", NOW + 90 * MIN],
		["한 시간 반 뒤에 말씀드릴게요", NOW + 90 * MIN],
		["2시간 뒤에 확인해서 공유드릴 예정입니다", NOW + 2 * HOUR],
		["10분쯤 후에 다시 볼게요", NOW + 10 * MIN],
		["I'll let you know in 30 minutes.", NOW + 30 * MIN],
		["I will get back to you in 2 hours", NOW + 2 * HOUR],
		["I'll check back in an hour and a half.", NOW + 90 * MIN],
		["I’ll follow up in half an hour", NOW + 30 * MIN],
		["I'll report back in 1 hour and 15 minutes", NOW + 75 * MIN],
	])("relative: %s", (text, due) => {
		expect(dues(text)).toEqual([due]);
	});

	test.each([
		["오후 3시에 결과 알려드릴게요", seoul("2026-12-16T15:00")],
		["오후 4시 30분에 보고드리겠습니다", seoul("2026-12-16T16:30")],
		["3시 반에 다시 확인할게요", seoul("2026-12-16T15:30")],
		["3시까지 확인하고 알려드릴게요", seoul("2026-12-16T15:00")],
		["15:30에 알려드릴게요", seoul("2026-12-16T15:30")],
		["I'll get back to you at 3pm.", seoul("2026-12-16T15:00")],
		["I'll let you know at 4:30 PM", seoul("2026-12-16T16:30")],
		["I'll check back by 17:00 today", seoul("2026-12-16T17:00")],
		["정오에 알려드릴게요", seoul("2026-12-17T12:00")],
	])("wall clock today: %s", (text, due) => {
		expect(dues(text)).toEqual([due]);
	});

	test("a clock that has passed today is tomorrow's, and 내일 pins the day", () => {
		expect(dues("오전 9시에 알려드릴게요")).toEqual([seoul("2026-12-17T09:00")]);
		expect(dues("내일 9시에 알려드릴게요")).toEqual([seoul("2026-12-17T09:00")]);
		expect(dues("내일 오후 2시에 알려드릴게요")).toEqual([seoul("2026-12-17T14:00")]);
		expect(dues("모레 오전 10시에 확인하고 알려드릴게요")).toEqual([seoul("2026-12-18T10:00")]);
		expect(dues("I'll let you know tomorrow at 9am")).toEqual([seoul("2026-12-17T09:00")]);
	});

	test("midnight and the night hours cross the date line the way people say them", () => {
		expect(dues("자정에 알려드릴게요")).toEqual([seoul("2026-12-17T00:00")]);
		expect(dues("I'll let you know at midnight")).toEqual([seoul("2026-12-17T00:00")]);
		expect(dues("내일 자정에 말씀드릴게요")).toEqual([seoul("2026-12-18T00:00")]);
		expect(dues("밤 1시에 알려드릴게요")).toEqual([seoul("2026-12-17T01:00")]);
		const lateNight = seoul("2026-12-16T23:50");
		expect(dues("30분 뒤에 알려드릴게요", lateNight)).toEqual([seoul("2026-12-17T00:20")]);
		expect(dues("12시 10분에 알려드릴게요", lateNight)).toEqual([seoul("2026-12-17T12:10")]);
		expect(dues("오전 12시 10분에 알려드릴게요", lateNight)).toEqual([seoul("2026-12-17T00:10")]);
	});

	test("the bot's zone decides the wall clock, daylight saving included", () => {
		// 2026-03-08 01:00 in New York is still EST; 3:00 that day is already EDT (the 2:00 hour does not exist).
		const before = Date.parse("2026-03-08T01:00:00-05:00");
		expect(dues("I'll let you know at 3am", before, "America/New_York")).toEqual([
			Date.parse("2026-03-08T03:00:00-04:00"),
		]);
		expect(dues("오후 3시에 알려드릴게요", before, "America/New_York")).toEqual([
			Date.parse("2026-03-08T15:00:00-04:00"),
		]);
		// The same instant is 15:00 in Tokyo: that hour is not after it, an hour later is.
		expect(dues("오후 4시에 알려드릴게요", before, "Asia/Tokyo")).toEqual([Date.parse("2026-03-08T16:00:00+09:00")]);
	});

	test("the earliest time of a sentence is its deadline; each sentence promises once, an answer at most four", () => {
		expect(dues("10분 뒤에 알려드릴게요, 오후 5시에도 결과 보고드릴게요")).toEqual([NOW + 10 * MIN]);
		expect(dues("10분 뒤에 1차, 오후 5시에 최종 보고드릴게요")).toEqual([seoul("2026-12-16T17:00")]);
		const found = findPromises(
			"안녕하세요.\n10분 뒤에 알려드릴게요.\n20분 뒤에 알려드릴게요.\n30분 뒤에 알려드릴게요. 40분 뒤에 알려드릴게요. 50분 뒤에 알려드릴게요.",
			NOW,
			ZONE,
		);
		expect(found.map((p) => p.dueAt)).toEqual([10, 20, 30, 40].map((m) => NOW + m * MIN));
		expect(found.map((p) => p.sentence)).toEqual([1, 2, 3, 4]);
		expect(found[0]?.said).toBe("10분 뒤에 알려드릴게요.");
	});

	test("the sentence ordinal is stable for the same text, so a re-read stores the same keys", () => {
		const text = "작업을 시작했습니다.\n\n- 30분 뒤에 알려드릴게요\n1. 내일 9시에 다시 확인할게요";
		expect(findPromises(text, NOW, ZONE)).toEqual(findPromises(text, NOW, ZONE));
		expect(findPromises(text, NOW, ZONE).map((p) => p.sentence)).toEqual([1, 2]);
	});
});

describe("what looks like a promise and is not", () => {
	test.each([
		["past tense", "30분 뒤에 알려드렸습니다"],
		["past tense (English)", "I let you know 30 minutes ago, and I'll get back to you yesterday"],
		["a question", "30분 뒤에 알려드릴까요?"],
		["an offer", "원하시면 30분 뒤에 알려드릴게요"],
		["an offer (English)", "Want me to check back in 30 minutes?"],
		["a negation", "30분 뒤에 알려드리지 않을게요"],
		["a negation (English)", "I won't get back to you in 30 minutes"],
		["a conditional", "작업이 끝나면 30분 뒤에 알려드릴게요"],
		["a conditional (English)", "If it fails I'll let you know in 30 minutes"],
		["no time", "끝나면 알려드릴게요"],
		["no time (English)", "I'll let you know when it's done"],
		["a time but no commitment", "배포는 30분 뒤에 끝납니다"],
		["a commitment to do, not to tell", "30분 뒤에 배포할게요"],
		["a limit, not a deadline", "2시간 안에 확인해서 공유드릴 예정입니다"],
		["a limit, not a deadline (English)", "I will get back to you within 2 hours"],
		["an estimate", "30분쯤 걸릴 예정이니 확인해서 알려드릴게요"],
		["a time something started", "오후 1시에 시작한 작업은 끝났고 다시 알려드릴게요"],
		["a time something runs from", "3시부터 점검할게요"],
		["a repeat, not a deadline", "30분마다 알려드릴게요"],
		["a date more than a week away", "8일 뒤에 알려드릴게요"],
		["an absurd delay", "200시간 뒤에 알려드릴게요"],
		["an hour that is a version number", "v3시리즈는 알려드릴게요"],
	])("%s promises nothing", (_name, text) => {
		expect(dues(text)).toEqual([]);
	});

	test("code, quotes and quoted words are not the speaker's own commitment", () => {
		expect(dues("```\n30분 뒤에 알려드릴게요\n```")).toEqual([]);
		expect(dues("`30분 뒤에 알려드릴게요` 라고 로그에 남깁니다")).toEqual([]);
		expect(dues("> 30분 뒤에 알려드릴게요\n앞 답에서 이렇게 말했습니다.")).toEqual([]);
		expect(dues('앞서 "30분 뒤에 알려드릴게요"라고 썼습니다.')).toEqual([]);
		expect(dues("```\n코드\n```\n30분 뒤에 알려드릴게요")).toEqual([NOW + 30 * MIN]);
	});

	test("a time already passed is no deadline", () => {
		expect(dues("오늘 오후 1시에 알려드릴게요")).toEqual([]);
		expect(dues("I'll let you know at 13:00 today")).toEqual([]);
	});

	test("the week limit is inclusive and the next minute is not", () => {
		expect(dues("168시간 뒤에 알려드릴게요")).toEqual([NOW + 7 * DAY]);
		expect(dues("169시간 뒤에 알려드릴게요")).toEqual([]);
	});
});

// Review of the first version: a named date or weekday, a day-part word, `0시`, clock look-alikes, negations the
// first rules missed, and past or estimate words that are only modifiers.
describe("named dates and weekdays pin the day", () => {
	// NOW is a Wednesday: Monday after next is 2026-12-21.
	test.each([
		["다음 주 월요일 오후 3시에 알려드릴게요", seoul("2026-12-21T15:00")],
		["이번 주 금요일 오전 10시에 알려드릴게요", seoul("2026-12-18T10:00")],
		["금요일 10시에 알려드릴게요", seoul("2026-12-18T10:00")],
		["수요일 오후 3시에 알려드릴게요", seoul("2026-12-16T15:00")],
		["수요일 오전 9시에 알려드릴게요", seoul("2026-12-23T09:00")],
		["12월 20일 오후 3시에 알려드릴게요", seoul("2026-12-20T15:00")],
		["I'll get back to you next Monday at 3pm", seoul("2026-12-21T15:00")],
		["I'll let you know on Friday at 10am", seoul("2026-12-18T10:00")],
		["I'll check back on Dec 20 at 3pm", seoul("2026-12-20T15:00")],
	])("%s", (text, due) => {
		expect(dues(text)).toEqual([due]);
	});

	test("a named day more than a week away or one the calendar does not have is no deadline, not today or tomorrow", () => {
		expect(dues("12월 25일 3시에 알려드릴게요")).toEqual([]);
		expect(dues("다음 주 목요일 오후 3시에 알려드릴게요")).toEqual([]);
		expect(dues("2월 30일 3시에 알려드릴게요")).toEqual([]);
		expect(dues("I'll get back to you on Dec 25 at 3pm")).toEqual([]);
	});
});

describe("clock readings", () => {
	test("the day-part word in front of an hour wins over an earlier one", () => {
		expect(dues("저녁에 점검한 결과를 아침 9시에 알려드릴게요")).toEqual([seoul("2026-12-17T09:00")]);
		expect(dues("밤새 돌린 결과를 오전 9시에 알려드릴게요")).toEqual([seoul("2026-12-17T09:00")]);
		expect(dues("오전에 돌린 결과를 저녁 9시에 알려드릴게요")).toEqual([seoul("2026-12-16T21:00")]);
	});

	test("0시 is midnight, not noon", () => {
		expect(dues("내일 0시에 알려드릴게요")).toEqual([seoul("2026-12-17T00:00")]);
		expect(dues("0시 30분에 알려드릴게요")).toEqual([seoul("2026-12-17T00:30")]);
	});

	test.each([["12:30:45에 알려드릴게요"], ["12:345에 알려드릴게요"], ["I'll let you know at 12:30:45"]])(
		"%s names no time of day",
		(text) => {
			expect(dues(text)).toEqual([]);
		},
	);
});

describe("negations and modifiers", () => {
	test.each([
		["30분 뒤에 안 알려드릴게요"],
		["I'll never get back to you in 30 minutes"],
		["I wouldn't check back in 30 minutes"],
	])("%s promises nothing", (text) => {
		expect(dues(text)).toEqual([]);
	});

	test("`안에` and `안으로` are no deadline of the closed shape; `don't worry` is not a negation", () => {
		expect(dues("30분 안에 알려드릴게요")).toEqual([]);
		expect(dues("30분 안으로 알려드릴게요")).toEqual([]);
		expect(dues("Don't worry, I'll let you know in 30 minutes")).toEqual([NOW + 30 * MIN]);
	});

	test("a past form or `완료 예정` that only modifies a noun does not void the promise", () => {
		expect(dues("확인했던 결과를 30분 뒤에 알려드릴게요")).toEqual([NOW + 30 * MIN]);
		expect(dues("완료 예정인 작업 결과를 30분 뒤에 알려드릴게요")).toEqual([NOW + 30 * MIN]);
	});

	test("the clause's own predicate in the past or as an estimate still dates the time", () => {
		expect(dues("30분 뒤에 끝났어요, 알려드릴게요")).toEqual([]);
		expect(dues("배포는 30분 뒤 완료 예정이라 알려드릴게요")).toEqual([]);
	});
});
