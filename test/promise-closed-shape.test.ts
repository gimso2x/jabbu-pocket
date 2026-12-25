import { describe, expect, test } from "bun:test";
import { findPromises } from "../src/core/promise-parse";
import { cpuNow } from "./helpers/cpu-time";

// The one shape read as a promise: the speaker's own promise word, a written-out deadline, and the deadline bound to it.
const ZONE = "Asia/Seoul";
const seoul = (iso: string): number => Date.parse(`${iso}:00+09:00`);
/** Thursday 10:00 in Seoul. */
const NOW = seoul("2026-12-24T10:00");
const dues = (text: string, now = NOW): number[] => findPromises(text, now, ZONE).map((p) => p.dueAt);

describe("read", () => {
	test.each([
		// a delay or a clock at the head of the clause, things to do in between
		["30분 뒤에 결과 알려드릴게요", "2026-12-24T10:30"],
		["내일 9시에 다시 확인할게요", "2026-12-25T09:00"],
		["내일 13시 14분에 내가 다시 볼게.", "2026-12-25T13:14"],
		["오후 3시까지 결과 정리해서 알려드리겠습니다", "2026-12-24T15:00"],
		["30분 뒤에 PR 확인하고 결과 정리해서 알려드릴게요", "2026-12-24T10:30"],
		["토요일 10시에 다시 볼게요", "2026-12-26T10:00"],
		["오후 3시쯤 빌드 결과를 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["내일 오전 9시에 서버에 올라온 로그를 확인할게요", "2026-12-25T09:00"],
		["3시에 빌드가 끝났는지 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["3일 뒤에 다시 확인할게요", "2026-12-27T10:00"],
		["자정까지 결과 공유하겠다", "2026-12-25T00:00"],
		// after a joint or an opener
		["배포는 끝났고, 30분 뒤에 결과 알려드릴게요", "2026-12-24T10:30"],
		["지금은 확답이 어렵지만 3시에 다시 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["3시에 실패한 배치를 다시 돌렸고, 30분 뒤에 결과 알려드릴게요", "2026-12-24T10:30"],
		["담당자가 남긴 질문은 내일 9시에 정리해서 알려드릴게요", "2026-12-25T09:00"],
		["그럼 제가 30분 뒤에 PR 확인하고 알려드릴게요", "2026-12-24T10:30"],
		["(빌드 진행 중) 15분 뒤에 결과 알려드릴게요", "2026-12-24T10:15"],
		// right before the promise, in the middle of the clause
		["결과는 30분 뒤에 알려드릴게요", "2026-12-24T10:30"],
		["결과는 30분 뒤에 알려드릴 예정입니다", "2026-12-24T10:30"],
		["빌드 로그를 3시에 다시 확인하겠습니다", "2026-12-24T15:00"],
		// `마다`, `매번`, `매일` said of something else than the time
		["30분 뒤에 서버마다 확인해서 알려드릴게요", "2026-12-24T10:30"],
		["30분 뒤에 서버마다 결과를 알려드릴게요", "2026-12-24T10:30"],
		["30분 뒤에 PR마다 상태를 알려드릴게요", "2026-12-24T10:30"],
		["3시에 레인마다 상태를 확인해서 알려드릴게요", "2026-12-24T15:00"],
		["매일 백업 결과를 30분 뒤에 알려드릴게요", "2026-12-24T10:30"],
		["매번 죽던 테스트를 30분 뒤에 다시 확인해서 알려드릴게요", "2026-12-24T10:30"],
		["I'll report back in 30 minutes with each day's numbers.", "2026-12-24T10:30"],
		// `N일` and `M/D` without a date's mark are a span and a ratio: they never move the clock to another day
		["30일 보관 설정을 확인해서 3시에 알려드릴게요", "2026-12-24T15:00"],
		["7일 보존 정책을 확인해서 3시에 알려드릴게요", "2026-12-24T15:00"],
		["7일 가용성 수치를 확인해서 3시에 알려드릴게요", "2026-12-24T15:00"],
		["1일 평균 호출 수를 정리해서 3시에 알려드릴게요", "2026-12-24T15:00"],
		["진행 3/4, 3시에 알려드릴게요", "2026-12-24T15:00"],
		["30일 오후 3시에 알려드릴게요", "2026-12-30T15:00"],
		["그 작업은 이 스레드에서 30분 뒤에 결과 알려드릴게요", "2026-12-24T10:30"],
		["결과는 3시에 확인 후 알려드리겠습니다", "2026-12-24T15:00"],
		// nouns that end like a verb's modifier
		["5시에 세션 상태 확인해서 알려드릴게요", "2026-12-24T17:00"],
		["5시에 메인 레인 상태 확인해서 알려드릴게요", "2026-12-24T17:00"],
		["5시에 최신 버전 확인해서 알려드릴게요", "2026-12-24T17:00"],
		["5시에 야간 배치 결과 확인해서 알려드릴게요", "2026-12-24T17:00"],
		// English: right after the promise, or at the head
		["I'll report back to you in 20 minutes", "2026-12-24T10:20"],
		["I'll check again in 1 day and a half.", "2026-12-25T22:00"],
		["I'll get back to you at 3pm", "2026-12-24T15:00"],
		["I'll let you know in 30 minutes", "2026-12-24T10:30"],
		["I'll check again in 2 days.", "2026-12-26T10:00"],
		["I'll update you about the deploy by 5pm.", "2026-12-24T17:00"],
		["I'll look into it and get back to you at 3pm.", "2026-12-24T15:00"],
		["In 30 minutes I'll let you know.", "2026-12-24T10:30"],
		["Done for now, and tomorrow at 9am I'll check again.", "2026-12-25T09:00"],
	])("%s is %s", (text, iso) => {
		expect(dues(text)).toEqual([seoul(iso)]);
	});
});

describe("dropped", () => {
	/** Said in the afternoon, when a `3시` of the same day is already past or close. */
	const AFTERNOON = seoul("2026-12-24T16:00");
	test.each([
		// a lookup range, or the time of the data
		["14:00-15:00 구간 로그를 확인해 드릴게요"],
		["오후 2시–4시 사이 지표를 확인해 드릴게요"],
		["3시부터 5시까지의 요청을 확인해 볼게요"],
		["3시부터 5시까지 요청을 확인해 볼게요"],
		["2시 이후 들어온 문의를 확인해 드릴게요"],
		["3시까지의 주문 내역을 확인해 드릴게요"],
		["3시까지의 내역을 알려드릴게요"],
		["3시에 타임아웃 난 요청을 확인해 드릴게요"],
		["3시에 머지한 PR을 확인해 드릴게요"],
		["3시에 머지된 PR을 확인해 드릴게요"],
		["3시에 죽은 워커를 확인해 드릴게요"],
		["3시에 푸시한 커밋을 확인해 드릴게요"],
		["오늘 3시에 올라온 로그를 확인할게요"],
		["오전 9시에 서버에 올라온 로그를 확인할게요"],
		["5시에 도는 크론 결과를 공유드릴게요"],
		["내일 9시 예약 건의 설정값을 지금 확인해 드릴게요"],
		["I'll check the logs from 2pm to 4pm and report back"],
		["I'll check the logs between 2pm and 3pm and report back"],
		["I'll check all requests after 2pm and report"],
		["I'll check the request that timed out at 3pm"],
		["I'll review the PR merged at 3pm and report back"],
		["I'll get back to you about the PR merged at 3pm"],
		["I'll look into why the alert fired at 2pm"],
		// someone else's schedule
		["CI가 30분 뒤에 결과를 올릴 거예요"],
		["CI가 3시에 끝날 예정입니다"],
		["모니터가 3시에 리포트를 보낼 예정입니다"],
		["모닝 브리핑 모니터가 내일 9시에 결과를 보고할 예정입니다"],
		["크론이 오후 6시에 요약을 공유할 예정입니다"],
		["담당자가 내일 10시에 회신할 겁니다"],
		["담당자가 내일 10시에 회신드릴 예정입니다"],
		["모니터는 30분 뒤에 결과를 알려드릴 예정입니다"],
		["서버는 30분 뒤에 점검 결과를 남길 것입니다"],
		["담당자께서 3시에 회신드릴 예정입니다"],
		["운영팀에서 30분 뒤에 답변드릴 예정입니다"],
		["모니터가 확인 중이고 5시에 알려드릴 예정입니다"],
		["we will see the report job run at 3pm"],
		["The job will report back at 5pm"],
		// a repeat
		["매일 9시에 알려드릴게요"],
		["매주 월요일 9시에 알려드릴게요"],
		["월요일마다 9시에 알려드릴게요"],
		["30분마다 알려드릴게요"],
		["Every day at 9am I'll report back."],
		["Every day, at 9am I'll report back."],
		["I'll report back at 9am every day."],
		["I'll report back at 9am, every day."],
		// a delay counted from an event, not from now
		["배포 30분 뒤에 결과를 알려드릴게요"],
		["5시에 배포하고 30분 뒤에 알려드릴게요"],
		["5시에 시작해서 30분 뒤에 알려드릴게요"],
		["내일 9시에 배포해서 30분 뒤에 다시 확인할게요"],
		["승인하시는 대로 30분 뒤에 알려드릴게요"],
		["배포가 끝난 뒤, 30분 뒤에 다시 확인할게요"],
		["실패 시에는 30분 뒤에 알려드릴게요"],
		["I'll deploy at 5pm and report back in 30 minutes"],
		// another day in the sentence: the clock is not pulled to today
		["다음 주에 확인해서 오후 5시에 알려드릴게요"],
		["다음 달에 확인해서 오후 5시에 알려드릴게요"],
		["일주일 뒤에 확인해서 오후 5시에 알려드릴게요"],
		["월말에 확인해서 오후 5시에 알려드릴게요"],
		["12/29, 오후 5시에 알려드릴게요"],
		["29일, 오후 5시에 알려드릴게요"],
		["일정은 29일, 결과는 오후 5시에 알려드릴게요"],
		["29일 결과는 오후 5시에 알려드릴게요"],
		["12/29 결과는 오후 5시에 알려드릴게요"],
		["In 3 days I'll report back at 5pm"],
		["On the 29th I'll report back at 5pm"],
		["On 12/29, I'll report back at 5pm"],
		["In a week I'll report back at 5pm"],
		["Next year I'll report back at 5pm"],
		["I'll rerun it in 2 days and report back at 5pm"],
		["I'll report back at 5pm, tomorrow."],
		["30분 뒤에 배포하고 다음 주에 결과 알려드릴게요"],
		["30분 뒤에 배포하고 1시간 지켜본 뒤 알려드릴게요"],
		// a repeat right before the promise, another zone, a deadline of another verb, another speaker
		["9시에 매일 알려드릴게요"],
		["5시까지 매시간 알려드릴게요"],
		["UTC 기준으로 5시에 알려드릴게요"],
		["미국 시간으로 오전 9시에 알려드릴게요"],
		["I'll report at 5pm, UTC"],
		["내일 9시에 실행되도록 크론을 등록하고 알려드릴게요"],
		["운영팀은 5시에 회신드리겠습니다"],
		["담당자는 30분 뒤에 알려드리겠습니다"],
		["30분 뒤에 운영팀에서 연락드리겠습니다"],
		// a figure of speech, a do-promise, no clause of its own
		["같은 건 로그만 보고 1분 안에 답할게."],
		["30분 뒤에 배포할게요"],
		["5시에 배포가 끝나니 확인해 드릴게요"],
		["크론은 5시에 돌고, 끝까지 확인할게요"],
		["내일 확인해서 5시에 알려드릴게요"],
		["I'll let you know at 5pm UTC"],
	])("%s", (text) => {
		expect(dues(text)).toEqual([]);
		expect(dues(text, AFTERNOON)).toEqual([]);
	});

	test("a deadline whose clause head is out of reach", () => {
		const task = "로그 확인하고 ";
		expect(dues(`30분 뒤에 ${task.repeat(10)}알려드릴게요`)).toHaveLength(1);
		for (let n = 14; n <= 24; n += 1)
			expect(dues(`결과 30분 뒤에 ${"a".repeat(n)} ${task.repeat(17)}알려드릴게요`)).toEqual([]);
	});

	test("the same words with a question, a negation, a condition, an offer, the past, a quote or code", () => {
		expect(dues("30분 뒤에 서버마다 알려드릴게요")).toHaveLength(1);
		for (const text of [
			"30분 뒤에 서버마다 알려드릴까요?",
			"30분 뒤에 서버마다 알려드리지 않을게요",
			"실패하면 30분 뒤에 서버마다 알려드릴게요",
			"원하시면 30분 뒤에 서버마다 알려드릴게요",
			"30분 뒤에 서버마다 알려드렸습니다",
			'앞서 "30분 뒤에 서버마다 알려드릴게요"라고 썼습니다',
			"> 30분 뒤에 서버마다 알려드릴게요",
			"`30분 뒤에 서버마다 알려드릴게요`",
		])
			expect(dues(text)).toEqual([]);
	});
});

describe("what the closed shape leaves as it was", () => {
	test("a passed clock, the week limit and the bot's zone", () => {
		expect(dues("오늘 9시에 알려드릴게요", seoul("2026-12-24T21:30"))).toEqual([]);
		expect(dues("7일 뒤에 알려드릴게요")).toEqual([seoul("2026-12-31T10:00")]);
		expect(dues("8일 뒤에 알려드릴게요")).toEqual([]);
		expect(findPromises("오후 3시에 알려드릴게요", NOW, "UTC").map((p) => p.dueAt)).toEqual([
			Date.parse("2026-12-24T15:00:00Z"),
		]);
	});

	test("one deadline per sentence (the earliest), four per answer, with the sentence and its ordinal", () => {
		const answer = [1, 2, 3, 4, 5].map((n) => `${n}0분 뒤에 알려드릴게요.`).join(" ");
		expect(findPromises(answer, NOW, ZONE).map((p) => [p.said, p.sentence])).toEqual([
			["10분 뒤에 알려드릴게요.", 0],
			["20분 뒤에 알려드릴게요.", 1],
			["30분 뒤에 알려드릴게요.", 2],
			["40분 뒤에 알려드릴게요.", 3],
		]);
		expect(dues("1시간 뒤에 알려드릴게요, 30분 뒤에도 알려드릴게요, 40분 뒤에 알려드릴게요")).toEqual([
			seoul("2026-12-24T10:40"),
		]);
	});
});

describe("a 100,000-character answer is read in linear time", () => {
	test.each([
		["promises in one sentence", "30분 뒤에 알려드릴게요, ".repeat(6500)],
		["many different deadlines", Array.from({ length: 6000 }, (_, i) => `${i % 160}시간 뒤에 알려드릴게요,`).join(" ")],
		["English promises", "i'll let you know at 3pm, ".repeat(4000)],
		["an unfinished English promise", "i'll and and and ".repeat(6000)],
		["digits", "1".repeat(100_000)],
		["dates and clocks", `${"12/29(화) 오후 3시 30분 ".repeat(5500)}알려드릴게요`],
		["plain prose", "서버에 올라온 로그를 보고 원인을 적었습니다 ".repeat(4000)],
	])("%s", (_name, text) => {
		const started = cpuNow();
		findPromises(text, NOW, ZONE);
		expect(cpuNow() - started).toBeLessThan(3000);
	});
});
