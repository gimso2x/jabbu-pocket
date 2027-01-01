// `<booldeck>` questions of an omp `ask` form: parsed as one choice per card, answered with booleans on a choice card.
import { afterEach, describe, expect, test } from "bun:test";
import type { ChannelPort, MessageRef, OutboundMessage, PostTarget } from "../src/channel/port";
import { createLogger } from "../src/log";
import type { OmpDialogAnswerer } from "../src/omp/driver";
import { type FormModel, formData, parseForm } from "../src/omp/form";
import { ExtensionUiTap } from "../src/omp/rpc-ui-tap";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalOrigin, type ApprovalStore } from "../src/safety/approval";
import { answerDialog } from "../src/safety/choice";
import { HOLD_NOTICE } from "../src/safety/choice-common";
import { ManualTimers } from "./helpers/approval-timers";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { within } from "./helpers/within";

const ORIGIN: ApprovalOrigin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM };

const card = (name: string, body = `<p>${name}?</p>`, attrs = "") => `<card name="${name}"${attrs}>${body}</card>`;
const deck = (cards: string, attrs = ' yes="Fix" no="Ignore"') => `<form><booldeck${attrs}>${cards}</booldeck></form>`;
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `c${i + 1}`);

function model(html: string): FormModel {
	const parsed = parseForm(html);
	if (parsed === undefined) throw new Error("fixture did not parse");
	return parsed;
}

/** Card writes and omp replies, awaited by predicate. */
class Seen<T> {
	readonly items: T[] = [];
	#waiters: Array<{ match: (item: T) => boolean; resolve: (item: T) => void }> = [];

	push(item: T): void {
		this.items.push(item);
		for (const waiter of this.#waiters.filter((w) => w.match(item))) {
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			waiter.resolve(item);
		}
	}

	waitFor(match: (item: T) => boolean): Promise<T> {
		const found = this.items.find(match);
		if (found !== undefined) return Promise.resolve(found);
		const { promise, resolve } = Promise.withResolvers<T>();
		this.#waiters.push({ match, resolve });
		return within(promise, 2_000, "an expected item");
	}
}

function harness(origin: ApprovalOrigin = ORIGIN) {
	const writes = new Seen<{ ts: string; msg: OutboundMessage }>();
	let next = 1;
	const port: ChannelPort = {
		platform: "discord",
		async post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
			const ts = String(900_000_000_000_000_000n + BigInt(next++));
			writes.push({ ts, msg });
			return { platform: "discord", conversationId: target.conversationId, messageId: ts };
		},
		async edit(ref, msg) {
			writes.push({ ts: ref.messageId, msg });
		},
		async react() {},
		async uploadFile() {
			return { fileId: "F1" };
		},
		async permalink() {
			return undefined;
		},
		mentionUser: (id) => `<@${id}>`,
	};
	const store: ApprovalStore = {
		judgeCardAnswer: () => ({ kind: "new" }),
		recordCardAnswer: () => undefined,
		hasCardAnswer: () => false,
		addAutoChoice: () => undefined,
		createApproval: () => undefined,
		getApproval: () => undefined,
		setApprovalMirrorRef: () => true,
		replyApproval: () => true,
		decideApproval: () => true,
		expirePendingApprovals: () => [],
	};
	const timers = new ManualTimers();
	const logs = new Seen<string>();
	const broker = new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(port),
		ownerUserId: OWNER,
		store,
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: Date.now }, redact }),
		timers,
	});
	const replies = new Seen<Record<string, unknown>>();
	const answerer: OmpDialogAnswerer = (request, signal) => answerDialog(broker, origin, request, signal);
	const tap = new ExtensionUiTap(
		() => undefined,
		(frame) => replies.push(frame),
		answerer,
	);
	return {
		writes,
		timers,
		replies,
		tap,
		send: (html: string, timeout?: number) =>
			tap.frame({ type: "extension_ui_request", method: "form", id: "f", html, timeout }),
		/** The broker logs `choice_requested` once the card takes replies. */
		requested: () => logs.waitFor((line) => line.includes("choice_requested")),
		/** The open card with its buttons attached. */
		async open() {
			await this.requested();
			return writes.waitFor((w) => (w.msg.buttons?.length ?? 0) > 0);
		},
		shows: (part: string) => writes.waitFor((w) => w.msg.text.includes(part)),
		click: (buttons: OutboundMessage["buttons"], index: number) =>
			broker.handleAction({ actionId: buttons?.[index]?.actionId ?? "missing", userId: OWNER }),
		answer: (text: string) => broker.answerDialog(origin.originKey, text),
		reply: async () => (await replies.waitFor((r) => r.id === "f")) as { data?: Record<string, unknown> },
	};
}

let h: ReturnType<typeof harness>;
afterEach(() => h?.tap.close());

describe("booldeck parsing", () => {
	test("one field per card: card labels beat the deck's, empty attributes fall back, nothing preselected, no Other", () => {
		const form = model(
			deck(
				card("a", "<p>A</p>", ' yes="Ship" no="Hold"') +
					card("b", "<p>B</p>", ' yes="" no=""') +
					card("c", "<p>C</p>", ' yes="Only"'),
			),
		);
		const labels = form.fields.map((f) => (f.kind === "choice" ? f.options.map((o) => o.label) : []));
		expect(labels).toEqual([
			["Ship", "Hold", "건너뛰기"],
			["Fix", "Ignore", "건너뛰기"],
			["Only", "Ignore", "건너뛰기"],
		]);
		for (const field of form.fields)
			expect(field).toMatchObject({ kind: "choice", multi: false, other: false, required: false });
		expect(formData(form, new Map())).toEqual({});
		const plain = model(deck(card("a"), ' yes="" no=""')).fields[0];
		expect(plain?.kind === "choice" ? plain.options.map((o) => o.label) : []).toEqual(["예", "아니오", "건너뛰기"]);
	});

	test("the question is the first heading or paragraph, then the other text and img alt; card text stays off the intro", () => {
		const form = model(
			`<form><p>Intro</p><booldeck><card name="q"><img src="x.png" alt="chart"><h3>Head</h3><p>More</p><ul><li>one</li></ul></card><card name="bare_card"></card><card name="long"><p>${"가".repeat(400)}</p></card></booldeck></form>`,
		);
		expect(form.fields.map((f) => f.title).slice(0, 2)).toEqual(["Head — chart — More — one", "bare_card"]);
		expect(form.fields[2]?.title).toBe("가".repeat(300));
		expect(form.intro).toBe("Intro");
	});

	test("controls outside the deck are read in order; controls inside it are omp's to ignore", () => {
		const form = model(
			`<form><label>Before <input name="before"></label><booldeck><card name="a"><p>A</p><input name="inner"></card><input name="stray"></booldeck><label>After <input name="after"></label></form>`,
		);
		expect(form.fields.map((f) => f.name)).toEqual(["before", "a", "after"]);
	});

	test("missing, empty or shared card names and a form of nothing but an empty deck are refused", () => {
		for (const html of [
			deck("<card><p>x</p></card>"),
			deck(card("")),
			deck(card("   ")),
			deck(card("a") + card("a")),
			deck(""),
			`<form><input name="a"><booldeck>${card("a")}</booldeck></form>`,
			`<form><input type="hidden" name="a" value="1"><booldeck>${card("a")}</booldeck></form>`,
		])
			expect(parseForm(html)).toBeUndefined();
	});

	test("a deck without cards is skipped, as omp skips it: the other questions are still asked", () => {
		for (const [html, names] of [
			[`<form><input name="a"><booldeck></booldeck></form>`, ["a"]],
			[`<form><booldeck><p>none</p></booldeck><label>B <input name="b"></label></form>`, ["b"]],
			[`<form><booldeck></booldeck><booldeck>${card("c")}</booldeck></form>`, ["c"]],
		] as const)
			expect(parseForm(html)?.fields.map((f) => f.name)).toEqual([...names]);
	});
});

describe("booldeck on a choice card", () => {
	test("Fix, Ignore and skip answer omp with booleans, the skipped card left out", async () => {
		h = harness();
		h.send(deck(card("첫째") + card("둘째") + card("셋째")));
		const shown = await h.open();
		expect(shown.msg.buttons?.map((b) => b.label)).toEqual(
			[1, 2, 3].flatMap((n) => [`${n}. Fix`, `${n}. Ignore`, `${n}. 건너뛰기`]),
		);
		expect(shown.msg.text).toContain("*Q1. 첫째?*");
		expect(shown.msg.text).not.toContain("기타");
		expect(shown.msg.text).not.toContain("(추천)");
		h.click(shown.msg.buttons, 0);
		h.click(shown.msg.buttons, 4);
		h.click(shown.msg.buttons, 8);
		expect((await h.reply()).data).toStrictEqual({ 첫째: true, 둘째: false });
		expect((await h.shows("✅ 답:")).msg.text).toContain("1) Fix · 2) Ignore · 3) 건너뛰기");
	});

	test("ten cards past the button limit are answered by number to the end", async () => {
		h = harness();
		const names = numbered(10);
		h.send(deck(names.map((n) => card(n)).join("")));
		const shown = await h.open();
		expect(shown.msg.buttons).toHaveLength(24);
		for (const [i] of names.entries()) {
			expect(await h.answer(String((i % 3) + 1))).toBe(true);
			if (i < names.length - 1) await h.shows(`↪ Q${i + 1}. `);
		}
		expect((await h.reply()).data).toStrictEqual({
			c1: true,
			c2: false,
			c4: true,
			c5: false,
			c7: true,
			c8: false,
			c10: true,
		});
	});

	test("a free-text reply is refused and the card asked again", async () => {
		h = harness();
		h.send(deck(card("a")));
		await h.open();
		for (const [text, problem] of [
			["나중에 볼게", "선택지에 없습니다"],
			["true", "선택지에 없습니다"],
			["4", "없는 번호입니다(1~3)"],
		] as const) {
			await h.answer(text);
			await h.shows(`⚠️ a?: ${problem}`);
		}
		expect(h.replies.items).toHaveLength(0);
		await h.answer("Ignore");
		expect((await h.reply()).data).toStrictEqual({ a: false });
	});

	test("names such as __proto__ and constructor are plain keys of the data", async () => {
		h = harness();
		h.send(deck(card("__proto__") + card("constructor") + card("toString")));
		const shown = await h.open();
		h.click(shown.msg.buttons, 0);
		h.click(shown.msg.buttons, 4);
		h.click(shown.msg.buttons, 6);
		const data = (await h.reply()).data ?? {};
		expect(JSON.stringify(data)).toBe('{"__proto__":true,"constructor":false,"toString":true}');
	});

	test("a deck the card cannot take is cancelled without a card", async () => {
		h = harness();
		h.send(deck(card("a") + card("a")));
		expect(await h.reply()).toMatchObject({ cancelled: true });
		expect(h.writes.items).toHaveLength(0);
	});

	test("an empty deck beside an input leaves the input on the card", async () => {
		h = harness();
		h.send(`<form><booldeck></booldeck><label>이름 <input name="who"></label></form>`);
		await h.requested();
		await h.answer("가람");
		expect((await h.reply()).data).toStrictEqual({ who: "가람" });
	});

	test("a deadline on a turn the owner did not start tells the model so: no card reads as skipped by the owner", async () => {
		h = harness({ ...ORIGIN, noAutoPick: true });
		h.send(deck(card("a") + card("b")), 30_000);
		await h.open();
		h.timers.fireAll();
		// omp refuses the unknown field and quotes its name in the tool error.
		expect((await h.reply()).data).toStrictEqual({ [HOLD_NOTICE]: "" });
	});

	test("the same deadline after one of two cards was answered quotes that answer with the notice", async () => {
		h = harness({ ...ORIGIN, noAutoPick: true });
		h.send(deck(card("a") + card("b")), 30_000);
		const shown = await h.open();
		h.click(shown.msg.buttons, 0);
		await h.shows("→ Fix");
		h.timers.fireAll();
		expect((await h.reply()).data).toStrictEqual({ a: true, [`${HOLD_NOTICE} 오너가 답한 것: a?: Fix`]: "" });
	});

	test("the same deadline with nothing left to ask adds no field omp would refuse", async () => {
		h = harness({ ...ORIGIN, noAutoPick: true });
		h.send(`<form><select name="s"><option disabled>x</option></select></form>`, 30_000);
		await h.requested();
		h.timers.fireAll();
		expect(Object.keys((await h.reply()).data ?? {})).not.toContain(HOLD_NOTICE);
	});

	test("the same deadline keeps the owner's boolean and puts the notice only in a field that is no card", async () => {
		h = harness({ ...ORIGIN, noAutoPick: true });
		h.send(
			`<form><booldeck>${card("a")}${card("b")}</booldeck><select name="s"><option>x</option></select></form>`,
			30_000,
		);
		const shown = await h.open();
		h.click(shown.msg.buttons, 0);
		await h.shows("→ 예");
		h.timers.fireAll();
		const data = (await h.reply()).data ?? {};
		expect(Object.keys(data)).toEqual(["a", "s"]);
		expect(data.a).toBe(true);
		expect(data.s).toContain("[jabbu]");
	});
});
