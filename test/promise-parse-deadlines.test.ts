import { describe, expect, test } from "bun:test";
import { findPromises } from "../src/core/promise-parse";
import { cpuNow } from "./helpers/cpu-time";

// Which times are a deadline: past events, lookup ranges and repeats are not, and a named date pins the clock.
const ZONE = "Asia/Seoul";
const seoul = (iso: string): number => Date.parse(`${iso}:00+09:00`);
/** Thursday 10:00 in Seoul. */
const NOW = seoul("2026-12-24T10:00");
const NEW_YEARS_EVE = seoul("2026-12-31T14:00");
const dues = (text: string, now = NOW): number[] => findPromises(text, now, ZONE).map((p) => p.dueAt);
const due = (iso: string | undefined): number[] => (iso === undefined ? [] : [seoul(iso)]);

describe("a time of a past event, a lookup range or a repeat is no deadline", () => {
	test.each([
		["지난 1시간 이내 로그를 확인해 보겠습니다"],
		["최근 30분 안에 들어온 요청을 확인해 보겠습니다"],
		["3시에 발생한 오류를 확인해 보겠습니다"],
		["9시에 배포된 버전을 확인해 볼게요"],
		["오전 9시 로그를 확인해 보겠습니다"],
		["어제 3시 장애 원인을 확인해서 말씀드리겠습니다"],
		["I'll check the 3pm error."],
		["I'll check the requests received in the last hour."],
		["I'll check the logs from within 30 minutes of the crash."],
		["매일 9시에 결과를 알려드리겠습니다"],
		["I'll post the summary every day at 9am."],
		["매주 월요일 9시에 결과를 알려드리겠습니다"],
		["빌드가 10분 안에 끝나는지 확인해 보겠습니다"],
		["타임아웃을 30분 이내로 줄일 수 있는지 확인해 보겠습니다"],
		["어제 오후 3시에 들어온 문의를 확인해 보겠습니다"],
		["아까 3시 알림을 확인해 보겠습니다"],
		["지난주 금요일 3시 배포를 확인해 보겠습니다"],
		["3시쯤 났던 장애를 확인해 보겠습니다"],
		["3시 장애 원인을 확인해서 알려드릴게요"],
		["9시 배포 결과를 확인해서 알려드릴게요"],
		["3시~4시 로그를 확인해 보겠습니다"],
		["I'll check the errors that happened at 3pm."],
		["I'll check what failed yesterday at 3pm."],
		["I'll check the 15:00 logs."],
		["I'll check whether the build finishes within 10 minutes."],
		["매시간 30분 뒤에 결과를 알려드릴게요"],
		["I'll send a report each morning at 9am."],
		["I'll send the report daily at 9am."],
		["매일, 9시에 알려드릴게요"],
		["오전 9시에 서버에 올라온 로그를 확인할게요"],
		["월요일마다 9시에 알려드릴게요"],
		["배포 30분 뒤에 발생한 오류를 확인해 보겠습니다"],
		["29일 배포 결과를 3시에 알려드릴게요"],
	])("%s", (text) => {
		expect(dues(text)).toEqual([]);
	});

	test.each([
		["3시에 오류를 확인해 보겠습니다", "2026-12-24T15:00"],
		["3시까지 오류 원인을 확인해 보겠습니다", "2026-12-24T15:00"],
		["오전 9시에 로그를 확인해 보겠습니다", "2026-12-25T09:00"],
		["어제 난 장애 원인을 오후 3시에 말씀드리겠습니다", "2026-12-24T15:00"],
		["어제 발생한 오류를 30분 뒤에 다시 확인할게요", "2026-12-24T10:30"],
		["지난 배포 로그를 오후 3시까지 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["토요일 10시에 확인할게요", "2026-12-26T10:00"],
		["30분 뒤에 결과를 알려드릴게요", "2026-12-24T10:30"],
		["2시간 뒤 결과를 알려드릴게요", "2026-12-24T12:00"],
		["오후 3시쯤 결과 알려드릴게요", "2026-12-24T15:00"],
		["3시에 한 번 더 확인할게요", "2026-12-24T15:00"],
		["3시에 확인한 뒤 알려드릴게요", "2026-12-24T15:00"],
		["3시에 빌드가 끝났는지 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["30분 뒤에 끝났는지 확인해 볼게요", "2026-12-24T10:30"],
		["30분 뒤에 실패한 작업을 다시 확인할게요", "2026-12-24T10:30"],
		["오후 3시쯤 빌드 결과를 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["내일 오전 9시에 서버에 올라온 로그를 확인할게요", "2026-12-25T09:00"],
		["12/20 장애 건을 3시에 확인해 보겠습니다", "2026-12-24T15:00"],
		["I'll get back to you in 30 minutes from now.", "2026-12-24T10:30"],
		["I'll check each error and reply at 3pm.", "2026-12-24T15:00"],
	])("%s is still %s", (text, iso) => {
		expect(dues(text)).toEqual(due(iso));
	});
});

describe("a time outside the closed shape is dropped, though a person may read a deadline in it", () => {
	test.each([
		["지난 주말 로그를 3시까지 확인해서 알려드릴게요"],
		["I'll check the error at 3pm."],
		["I'll report on yesterday's outage at 3pm."],
		["1시간 이내에 로그를 확인해 보겠습니다"],
		["30분 안에 요청을 확인해 보겠습니다"],
		["3시 정각에 알려드릴게요"],
		["3시 전까지 알려드릴게요"],
		["3시 이후에 결과를 알려드릴게요"],
		["3시 회의 전까지 정리해서 공유드릴게요"],
		["30분 안에 원인이 뭔지 알려드릴게요"],
		["30분 안에 가능한지 알려드릴게요"],
		["배포 30분 뒤에 결과를 알려드릴게요"],
		["10분마다 확인하다가 3시에 결과를 알려드릴게요"],
		["29일 장애 로그를 3시에 확인해 보겠습니다"],
		["I'll get back to you within 30 minutes from now."],
		["I'll confirm in 45 minutes after restarting the service."],
		["I'll send the summary before the 3pm meeting."],
		["I'll check the daily report at 3pm."],
		["I'll reply within 30 minutes."],
		["29일에 확인해서 오후 3시에 알려드릴게요"],
	])("%s", (text) => {
		expect(dues(text)).toEqual([]);
	});
});

describe("a named date pins the clock", () => {
	test.each([
		["2026-12-29 15:00에 결과를 알려드리겠습니다", "2026-12-29T15:00"],
		["2026-12-29T15:00에 결과를 알려드리겠습니다", "2026-12-29T15:00"],
		["2026/12/29 오후 3시에 알려드릴게요", "2026-12-29T15:00"],
		["2026.12.29 오후 3시에 알려드릴게요", "2026-12-29T15:00"],
		["12/29 오후 3시에 결과를 알려드리겠습니다", "2026-12-29T15:00"],
		["12/29(화) 오전 9시에 알려드릴게요", "2026-12-29T09:00"],
		["29일 오후 3시에 확인해서 알려드릴게요", "2026-12-29T15:00"],
		["29일 화요일 오후 3시에 알려드릴게요", "2026-12-29T15:00"],
		["이틀 뒤 3시에 확인해서 알려드릴게요", "2026-12-26T15:00"],
		["사흘 후 오전 9시에 알려드릴게요", "2026-12-27T09:00"],
		["하루 뒤 오후 3시에 알려드릴게요", "2026-12-25T15:00"],
		["3일 뒤 오전 9시에 확인해서 알려드릴게요", "2026-12-27T09:00"],
		["I'll report back on 2026-12-29 at 3pm.", "2026-12-29T15:00"],
		["I'll check back on the 29th at 3pm.", "2026-12-29T15:00"],
		["I'll check back in 2 days at 3pm.", "2026-12-26T15:00"],
		["I'll check back the day after tomorrow at 3pm.", "2026-12-26T15:00"],
		["I'll check back on 29 December at 3pm.", "2026-12-29T15:00"],
	])("%s is %s", (text, iso) => {
		expect(dues(text)).toEqual(due(iso));
	});

	test.each([
		["다음 주 오후 3시에 다시 확인하겠습니다"],
		["I'll check back next week at 3pm."],
		["글피 3시에 확인해서 알려드릴게요"],
		["모레 말고 글피 3시에 확인해서 알려드릴게요"],
		["한 달 뒤 3시에 확인해 보겠습니다"],
		["2주 후 3시에 확인해 보겠습니다"],
		["다음 달 3시에 확인해 보겠습니다"],
		["내년 3시에 확인해 보겠습니다"],
		["월말 3시에 확인해 보겠습니다"],
		["주말 3시에 확인해 보겠습니다"],
		["2월 30일 3시에 알려드릴게요"],
		["13/45 3시에 알려드릴게요"],
		["2026-02-30 15:00에 알려드릴게요"],
		["2025-12-29 15:00에 알려드릴게요"],
		["12/29 또는 12/30 3시에 알려드릴게요"],
		["1/15 오후 3시에 알려드릴게요"],
		["23일 오후 3시에 알려드릴게요"],
		["I'll check back next month at 3pm."],
		["I'll check back over the weekend at 3pm."],
		["I'll check back in two weeks at 3pm."],
		["29일에 확인하고 오후 3시에 알려드릴게요"],
		["29일에 확인해 보고, 오후 3시에 알려드릴게요"],
		["내일 확인하고 3시에 알려드릴게요"],
		["I'll check tomorrow and report back at 3pm."],
		["29일 오후 3시"],
		["12/29에 알려드릴게요"],
	])("%s is not moved to today", (text) => {
		expect(dues(text)).toEqual([]);
	});

	test.each([
		["1/2 정도 확인했고 3시에 알려드릴게요", "2026-12-24T15:00"],
		["3/4 완료 상태를 3시에 알려드릴게요", "2026-12-24T15:00"],
		["24/7 감시 결과를 3시에 알려드릴게요", "2026-12-24T15:00"],
		["logs/12/29 파일을 3시에 확인할게요", "2026-12-24T15:00"],
		["3일 동안 쌓인 건수를 3시에 알려드릴게요", "2026-12-24T15:00"],
		["3일간의 추이를 3시에 알려드릴게요", "2026-12-24T15:00"],
		["3일치 로그를 3시에 확인할게요", "2026-12-24T15:00"],
		["최근 7일 지표를 3시에 알려드릴게요", "2026-12-24T15:00"],
		["오늘 작업 마무리하고 3시에 알려드릴게요", "2026-12-24T15:00"],
		["내일 오전 9시에 알려드릴게요", "2026-12-25T09:00"],
		["모레 오후 3시에 알려드릴게요", "2026-12-26T15:00"],
		["12월 29일 오후 3시에 알려드릴게요", "2026-12-29T15:00"],
		["다음 주 월요일 오전 10시에 알려드릴게요", "2026-12-28T10:00"],
		["I'll check back tomorrow at 9am.", "2026-12-25T09:00"],
		["30분 뒤에 알려드릴게요, 다음 주 계획도 같이요", "2026-12-24T10:30"],
		["다음 주 일정은 30분 뒤에 알려드릴게요", "2026-12-24T10:30"],
	])("%s is still %s", (text, iso) => {
		expect(dues(text)).toEqual(due(iso));
	});

	test.each([
		["1/2 오전 9시에 알려드릴게요", "2027-01-02T09:00"],
		["2일 오전 9시에 알려드릴게요", "2027-01-02T09:00"],
		["31일 오후 3시에 알려드릴게요", "2026-12-31T15:00"],
		["12/31 자정에 알려드릴게요", "2027-01-01T00:00"],
		["내일 자정에 알려드릴게요", "2027-01-02T00:00"],
		["2일 뒤 오후 3시에 알려드릴게요", "2027-01-02T15:00"],
		["자정에 알려드릴게요", "2027-01-01T00:00"],
	])("across the year: %s is %s", (text, iso) => {
		expect(dues(text, NEW_YEARS_EVE)).toEqual(due(iso));
	});
});

describe("long answers are read in linear time", () => {
	test.each([
		["joints", `${"고 ".repeat(32_000)}알려드릴게요`],
		["clock readings", `알려드릴게요 ${"3시 ".repeat(22_000)}`],
		["delays with commas", `I'll let you know ${"in 1 minute, ".repeat(5000)}`],
		["dates", `알려드릴게요 ${"29일 3시 ".repeat(8000)}`],
		["ratios", `알려드릴게요 ${"1/2 ".repeat(16_000)}`],
		["spaces", `${" ".repeat(65_536)}알려드릴게요`],
	])("%s", (_name, text) => {
		const started = cpuNow();
		findPromises(text, NOW, ZONE);
		expect(cpuNow() - started).toBeLessThan(3000);
	});
});
