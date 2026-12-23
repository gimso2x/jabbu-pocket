// omp's own timer runs from the moment it asked. What passes before a card is up (the flush of the turn's text, the
// post itself) comes out of the card's deadline, whoever started the turn: ended first, omp drops the answers given.
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import type { ChannelPort } from "../src/channel/port";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { answerDialogsFor } from "../src/daemon/daemon-host-tools";
import { createLogger } from "../src/log";
import type { OmpDialogRequest, OmpDialogResponse } from "../src/omp/driver";
import { redact } from "../src/redact";
import { ApprovalBroker } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { registryOf } from "./helpers/channels";
import { within } from "./helpers/within";

const ORIGIN = "discord/dm/700000000000000111";
const FLUSH_MS = 700;
const POST_MS = 1_500;
const clock = { t: 0, now: () => clock.t };
let store: Store;
let timers: ManualTimers;
let broker: ApprovalBroker;
let uptime: Mock<() => number>;
let posts = 0;

const port: ChannelPort = {
	platform: "discord",
	post: async (target) => {
		clock.t += POST_MS;
		posts += 1;
		return { platform: "discord", conversationId: target.conversationId, messageId: `90000000000000000${posts}` };
	},
	edit: async () => {},
	react: async () => {},
	uploadFile: async () => ({ fileId: "F1" }),
	permalink: async () => undefined,
	mentionUser: () => "",
};

beforeEach(() => {
	clock.t = 1_800_000_000_000;
	posts = 0;
	uptime = spyOn(performance, "now").mockReturnValue(0);
	timers = new ManualTimers();
	const log = createLogger({ sink: () => undefined, clock, redact });
	store = openStore({ path: ":memory:", clock, redact });
	const channels = registryOf(port);
	broker = new ApprovalBroker({ timezone: "Asia/Seoul", channels, ownerUserId: "1", log, store, clock, timers });
});
afterEach(() => {
	uptime.mockRestore();
	store.close();
});

/** What omp gets for `request` in a turn the owner started, the turn's text taking `FLUSH_MS` to flush. */
function ask(request: OmpDialogRequest): Promise<OmpDialogResponse | undefined> {
	const ctx = { broker, log: createLogger({ sink: () => undefined, clock, redact }) } as unknown as DaemonContext;
	const answer = answerDialogsFor(ctx, ORIGIN, async () => {
		uptime.mockReturnValue(FLUSH_MS);
	});
	if (answer === undefined) throw new Error("no dialog answerer");
	return answer(request, new AbortController().signal);
}

const question = (id: string) => ({
	id,
	question: `${id}?`,
	options: [{ label: "a" }, { label: "b" }],
	recommended: 0,
});
const TWO = { method: "ask", id: "r1", questions: [question("q1"), question("q2")] } satisfies OmpDialogRequest;

test("오너 턴의 카드 마감에서도 게시까지 걸린 시간을 빼, omp보다 먼저 끝나며 이미 한 답을 살린다", async () => {
	const response = ask({ ...TWO, timeout: 4_000 });
	// One second before omp's own timer, which has been running since the request.
	const deadline = await within(timers.armed(4_000 - 1_000 - FLUSH_MS - POST_MS), 2_000, "the card's deadline");
	expect(await broker.answerDialog(ORIGIN, "2")).toBe(true);
	timers.fire(deadline);
	expect(await response).toEqual({
		answers: [
			{ id: "q1", selectedOptions: ["b"] },
			{ id: "q2", selectedOptions: ["a"] },
		],
	});
});

test("게시가 마감보다 오래 걸리면 카드는 바로 끝난다", async () => {
	const response = ask({ method: "select", id: "r2", title: "고를 것", options: ["a", "b"], timeout: 2_000 });
	timers.fire(await within(timers.armed(0), 2_000, "the card's deadline"));
	expect(await response).toEqual({ cancelled: true, timedOut: true });
});

test("omp의 마감이 없는 카드는 전처럼 게시한 때부터 센다", async () => {
	const response = ask(TWO);
	await within(timers.armed(30 * 60_000), 2_000, "the card's deadline");
	expect(await broker.answerDialog(ORIGIN, "1")).toBe(true);
	expect(await broker.answerDialog(ORIGIN, "1")).toBe(true);
	expect(await response).toMatchObject({ answers: [{ selectedOptions: ["a"] }, { selectedOptions: ["a"] }] });
});
