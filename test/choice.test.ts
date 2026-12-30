import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ActionButton,
	ChannelPort,
	MessageRef,
	OutboundMessage,
	PostTarget,
	SecretModalHandle,
	SecretModalOptions,
} from "../src/channel/port";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import { buildSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { DiscordAdapter } from "../src/discord/adapter";
import { buttonRows, DiscordChannel } from "../src/discord/channel";
import { mrkdwnToDiscord } from "../src/discord/format";
import { createLogger } from "../src/log";
import type { OmpAskQuestion, OmpDialogAnswerer, OmpDialogRequest, OmpDialogResponse } from "../src/omp/driver";
import { parseForm } from "../src/omp/form";
import { ExtensionUiTap } from "../src/omp/rpc-ui-tap";
import { clearSecretIndex, redact } from "../src/redact";
import {
	ApprovalBroker,
	type ApprovalOrigin,
	type ApprovalStore,
	type AutoChoiceInput,
	approvalActionId,
	CHOICE_ACTION_PREFIX,
	choiceActionId,
	type ExpiredApproval,
	parseApprovalActionId,
	parseChoiceActionId,
	RESTART_CUT_CARD_TEXT,
} from "../src/safety/approval";
import { answerDialog } from "../src/safety/choice";
import { deadlineOf, HOLD_NOTICE, withElapsed } from "../src/safety/choice-common";
import { formText } from "../src/safety/form-choice";
import { openStore, type Store } from "../src/store/db";
import { CardTransport, ManualTimers } from "./helpers/approval-timers";
import { makeHome, OWNER, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { within } from "./helpers/within";

describe("choice", () => {
	const DM = OWNER_DM;
	const ORIGIN = { originKey: `discord/dm/${DM}`, channel: DM, threadTs: "700000000000000001" };
	const START = 1_800_000_000_000;
	const clock = { t: START, now: () => clock.t };

	/** Collects values and lets a test await the first one matching a predicate (already seen or arriving later). */
	class Seen<T> {
		readonly items: T[] = [];
		#waiters: Array<{ match: (item: T) => boolean; resolve: (item: T) => void }> = [];

		push(item: T): void {
			this.items.push(item);
			for (const waiter of [...this.#waiters]) {
				if (!waiter.match(item)) continue;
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

	interface CardWrite {
		kind: "post" | "edit";
		target: PostTarget;
		ts: string;
		msg: OutboundMessage;
	}

	class RecordingPort implements ChannelPort {
		readonly platform = "discord" as const;
		readonly writes = new Seen<CardWrite>();
		#next = 1;

		async post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
			const ts = String(900_000_000_000_000_000n + BigInt(this.#next++));
			this.writes.push({ kind: "post", target, ts, msg });
			return { platform: "discord", conversationId: target.conversationId, messageId: ts };
		}
		async edit(ref: MessageRef, msg: OutboundMessage): Promise<void> {
			this.writes.push({ kind: "edit", target: { conversationId: ref.conversationId }, ts: ref.messageId, msg });
		}
		async react(): Promise<void> {}
		async uploadFile(): Promise<{ fileId: string }> {
			return { fileId: "F1" };
		}
		async permalink(): Promise<string | undefined> {
			return undefined;
		}
		mentionUser(userId: string): string {
			return `<@${userId}>`;
		}
	}

	/** The delays of the timers still armed (`ManualTimers` numbers its timers from 1, in `delays` order). */
	const armedDelays = (timers: ManualTimers) => timers.delays.filter((_, i) => timers.callbacks.has(i + 1));

	type StoredApproval = Omit<ExpiredApproval, "approvalId"> & {
		status: string;
		originKey: string | null;
		replyTs: string | null;
		replyText: string | null;
	};

	function memoryStore(): ApprovalStore & { rows: Map<string, StoredApproval>; autoChoices: AutoChoiceInput[] } {
		const autoChoices: AutoChoiceInput[] = [];
		const rows = new Map<string, StoredApproval>();
		/** Applies `change` to a row that is still pending; false (and no change) otherwise. */
		const settle = (id: string, change: Partial<StoredApproval>) => {
			const row = rows.get(id);
			if (row?.status !== "pending") return false;
			Object.assign(row, change);
			return true;
		};
		return {
			rows,
			autoChoices,
			judgeCardAnswer: () => ({ kind: "new" }),
			recordCardAnswer: () => undefined,
			hasCardAnswer: () => false,
			addAutoChoice: (input) => {
				autoChoices.push(input);
			},
			createApproval: ({ approvalId, channel, messageTs, summary, originKey, originThreadRef }) => {
				rows.set(approvalId, {
					status: "pending",
					channel,
					messageTs,
					summary,
					originKey: originKey ?? null,
					replyTs: null,
					replyText: null,
					originThreadRef: originThreadRef ?? null,
					mirrorRef: null,
				});
			},
			getApproval: (id) => rows.get(id),
			setApprovalMirrorRef: (id, mirrorRef) => settle(id, { mirrorRef }),
			replyApproval: (id, replyTs, text) => settle(id, { status: "replied", replyTs, replyText: text }),
			decideApproval: (id, status) => settle(id, { status }),
			expirePendingApprovals: () =>
				[...rows]
					.filter(([, row]) => row.status === "pending")
					.map(([approvalId, row]) => {
						row.status = "expired";
						const { channel, messageTs, summary, originThreadRef, mirrorRef } = row;
						return { approvalId, channel, messageTs, summary, originThreadRef, mirrorRef };
					}),
		};
	}

	/** omp's decoded dialog frames through `ExtensionUiTap`, answered by real choice cards on a recording port. */
	function harness(timezone = "Asia/Seoul", origin: ApprovalOrigin = ORIGIN) {
		clock.t = START;
		const port = new RecordingPort();
		const timers = new ManualTimers();
		const store = memoryStore();
		const logs = new Seen<string>();
		const options = { timezone, channels: registryOf(port), ownerUserId: OWNER, store, clock };
		const broker = new ApprovalBroker({
			...options,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			timers,
		});
		const replies = new Seen<Record<string, unknown>>();
		const answered: Array<Promise<OmpDialogResponse | undefined>> = [];
		const answerer: OmpDialogAnswerer = (request, signal) => {
			const response = answerDialog(broker, origin, request, signal);
			answered.push(response);
			return response;
		};
		const tap = new ExtensionUiTap(
			() => undefined,
			(frame) => replies.push(frame),
			answerer,
		);
		const send = (frame: Record<string, unknown>): void => tap.frame({ type: "extension_ui_request", ...frame });
		/** The n-th card is open (registered, buttons attached): the broker logs `choice_requested` right after. */
		const requested = (n: number) =>
			logs.waitFor(() => logs.items.filter((line) => line.includes("choice_requested")).length >= n);
		return {
			port,
			timers,
			store,
			broker,
			logs,
			replies,
			answered,
			send,
			ask: (id: string, questions: unknown[]) => send({ method: "ask", id, questions }),
			/** A daemon restart: a fresh broker on the same port and ledger. */
			reboot: () => new ApprovalBroker({ ...options, log: createLogger({ sink: () => undefined, clock, redact }) }),
			/** A card's first version (buttons attached, or the post itself for a reply-only card), skipping card `skipTs`. */
			card: (withButtons: boolean, skipTs?: string) =>
				port.writes.waitFor(
					(w) =>
						w.ts !== skipTs &&
						(withButtons ? w.kind === "edit" && (w.msg.buttons?.length ?? 0) > 0 : w.kind === "post"),
				),
			edited: (ts: string, part: string) =>
				port.writes.waitFor((w) => w.kind === "edit" && w.ts === ts && w.msg.text.includes(part)),
			finalEdit: (ts: string) =>
				port.writes.waitFor((w) => w.kind === "edit" && w.ts === ts && w.msg.buttons?.length === 0),
			click: (button: ActionButton | undefined) =>
				broker.handleAction({ actionId: button?.actionId ?? "missing", userId: OWNER }),
			/** A message in the asking conversation, which the open card may take as its answer. */
			answer: (text: string) => broker.answerDialog(ORIGIN.originKey, text),
			/** `answer(text)` once the n-th card is open. */
			answerAfter: async (n: number, text: string) => {
				await requested(n);
				return broker.answerDialog(ORIGIN.originKey, text);
			},
			/** A reply (`replyTs`) in the thread of card `ts`. */
			cardReply: (ts: string | undefined, replyTs: string, text: string) =>
				broker.handleCardReply({ approvalId: `${DM}:${ts}`, ts: replyTs, text }),
			/** omp got `body` as the answer to its dialog `id`. */
			expectReply: async (id: string, body: Record<string, unknown>) =>
				expect(await replies.waitFor((r) => r.id === id)).toEqual(reply(id, body)),
			requested,
			/** The child is gone: the cards still waiting are closed. */
			close: async () => tap.close(),
		};
	}

	const reply = (id: string, body: Record<string, unknown>) => ({ type: "extension_ui_response", id, ...body });

	/** Question `q<n>` of an `ask` dialog, one option per label. */
	const q = (n: number, question: string, labels: string[], extra: Record<string, unknown> = {}) => ({
		id: `q${n}`,
		question,
		options: labels.map((label) => ({ label })),
		...extra,
	});
	/** omp's response to an `ask` whose question `q<n>` got the n-th list of picks. */
	const selected = (...picks: string[][]) => ({
		answers: picks.map((selectedOptions, i) => ({ id: `q${i + 1}`, selectedOptions })),
	});

	let h: ReturnType<typeof harness>;
	beforeEach(() => {
		h = harness();
	});
	afterEach(() => h.close());

	describe("choice action ids", () => {
		test("round trip; approval ids and malformed ids are not choice ids, choice ids are not approval ids", () => {
			const id = choiceActionId(3, DM, "700000000000000007");
			expect(id).toBe(`jabbu:choice:3:${DM}:700000000000000007`);
			expect(parseChoiceActionId(id)).toEqual({ index: 3, channel: DM, ts: "700000000000000007" });
			expect(parseApprovalActionId(id)).toBeUndefined();
			expect(parseChoiceActionId(`jabbu:approval:approve:${DM}:700000000000000002`)).toBeUndefined();
			expect(parseChoiceActionId(`jabbu:choice:x:${DM}:700000000000000002`)).toBeUndefined();
			expect(parseChoiceActionId(`jabbu:choice:1:${DM}`)).toBeUndefined();
		});
	});

	describe("omp dialogs answered on choice cards", () => {
		test("select: a button card in the asking thread; the n-th click answers omp with options[n]", async () => {
			h.send({ method: "select", id: "u1", title: "배포 방식", options: ["blue-green", "canary", "rolling"] });
			const posted = await h.card(false);
			expect(posted.target).toEqual({ conversationId: DM, threadId: ORIGIN.threadTs });
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["blue-green", "canary", "rolling"]);
			expect(shown.msg.buttons?.map((b) => b.actionId)).toEqual([0, 1, 2].map((n) => choiceActionId(n, DM, shown.ts)));
			expect(shown.msg.buttonsNote).toContain("까지 답이 없으면 취소로 처리됩니다");
			// Only the owner's click counts.
			expect(h.broker.handleAction({ actionId: shown.msg.buttons?.[1]?.actionId ?? "", userId: "U_OTHER" })).toBe(
				false,
			);
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			await h.expectReply("u1", { value: "canary" });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("✅ 선택: canary");
			expect(h.store.rows.get(`${DM}:${shown.ts}`)).toMatchObject({ status: "replied", replyText: "canary" });
			// A second click on the closed card does nothing.
			expect(h.click(shown.msg.buttons?.[0])).toBe(false);
			await h.close();
			expect(h.replies.items).toHaveLength(1);
		});

		test("select rows `label — description`: buttons show the label, the card lists each row whole, omp gets the whole row", async () => {
			const options = ["로컬만 — OCI 카드만 먼저", "전부 — 원격 호스트까지"];
			h.send({ method: "select", id: "d1", title: "범위", options });
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["로컬만", "전부"]);
			expect(shown.msg.text).toContain("1. 로컬만 — OCI 카드만 먼저\n2. 전부 — 원격 호스트까지");
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			await h.expectReply("d1", { value: options[1] });
			h.send({ method: "select", id: "d2", title: "범위", options });
			expect(await h.answerAfter(2, "로컬만")).toBe(true);
			await h.expectReply("d2", { value: options[0] });
		});

		test("select with more than 5 options: a numbered list, answered by number, label or free text", async () => {
			const options = ["a", "b", "c", "d", "e", "f"];
			h.send({ method: "select", id: "u1", title: "고르기", options });
			const posted = await h.card(false);
			expect(posted.msg.buttons).toBeUndefined();
			expect(posted.msg.text).toContain("6. f");
			expect(posted.msg.text).toContain("번호로 이 스레드에 답장해 주세요");
			expect(await h.answerAfter(1, " 6 ")).toBe(true);
			await h.expectReply("u1", { value: "f" });
			h.send({ method: "select", id: "u2", title: "고르기", options });
			expect(await h.answerAfter(2, "c")).toBe(true);
			await h.expectReply("u2", { value: "c" });
		});

		test("select with numeric labels: an out-of-range number naming a label picks that label", async () => {
			const options = ["2023", "2024", "2025", "2026", "2027", "2028"];
			h.send({ method: "select", id: "y1", title: "연도", options });
			const posted = await h.card(false);
			expect(posted.msg.text).toContain("6. 2028");
			expect(await h.answerAfter(1, "2024")).toBe(true);
			await h.expectReply("y1", { value: "2024" });
			h.send({ method: "select", id: "y2", title: "연도", options: ["10", "20"] });
			expect(await h.answerAfter(2, "10")).toBe(true);
			await h.expectReply("y2", { value: "10" });
			// An in-range number still picks its row, even when a label looks the same.
			h.send({ method: "select", id: "y3", title: "수", options: ["2", "3"] });
			expect(await h.answerAfter(3, "2")).toBe(true);
			await h.expectReply("y3", { value: "3" });
		});

		const OTHER = "Other (type your own)";
		const FOUR = ["a", "b", "c", "d"];

		test("select with an Other row: text outside the options picks the Other row, the next input gets the text without a card", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: [...FOUR, OTHER] });
			const shown = await h.card(true);
			expect(await h.answerAfter(1, "분석부터 보여줘")).toBe(true);
			await h.expectReply("s1", { value: OTHER });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("✅ 선택: 기타 — 분석부터 보여줘");
			const posts = h.port.writes.items.filter((w) => w.kind === "post").length;
			h.send({ method: "input", id: "i1", title: "고르기" });
			await h.expectReply("i1", { value: "분석부터 보여줘" });
			expect(h.port.writes.items.filter((w) => w.kind === "post")).toHaveLength(posts);
			// Used once: the next input opens a card.
			h.send({ method: "input", id: "i2", title: "다시" });
			await h.requested(2);
		});

		test("qa-z #92: a last row that merely ends in ' (type your own)' is no Other row and takes no free text", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: ["a", "b", "Custom (type your own)"] });
			expect(await h.answerAfter(1, "아무 글")).toBe(false);
			expect(await h.answer("b")).toBe(true);
			await h.expectReply("s1", { value: "b" });
		});

		test("select with an Other row: a number or label still picks that option; a card-thread reply outside the options picks Other", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: [...FOUR, OTHER] });
			expect(await h.answerAfter(1, "2")).toBe(true);
			await h.expectReply("s1", { value: "b" });
			h.send({ method: "select", id: "s2", title: "고르기", options: [...FOUR, OTHER] });
			await h.requested(2);
			const second = h.port.writes.items.filter((w) => w.kind === "post").at(-1);
			expect(h.cardReply(second?.ts, "700000000000000091", "d")).toEqual({ kind: "settled" });
			await h.expectReply("s2", { value: "d" });
			h.send({ method: "select", id: "s3", title: "고르기", options: [...FOUR, OTHER] });
			await h.requested(3);
			const third = h.port.writes.items.filter((w) => w.kind === "post").at(-1);
			expect(h.cardReply(third?.ts, "700000000000000092", "다른 얘기")).toEqual({ kind: "settled" });
			await h.expectReply("s3", { value: OTHER });
		});

		test("select without an Other row: outside text is refused, the card stays open with one hint line, a number still answers", async () => {
			h.send({ method: "select", id: "s1", title: "승인", options: ["허용", "거부"] });
			const shown = await h.card(true);
			expect(await h.answerAfter(1, "음 잠깐만")).toBe(false);
			expect(await h.answer("아니 그게 아니라")).toBe(false);
			// A card-thread reply is ignored, not settled as the card's answer.
			expect(h.cardReply(shown.ts, "700000000000000091", "음")).toEqual({ kind: "duplicate" });
			const hint = await h.port.writes.waitFor(
				(w) => w.kind === "edit" && w.msg.text.includes("번호나 선택지 이름으로"),
			);
			expect(h.port.writes.items.filter((w) => w.msg.text.includes("번호나 선택지 이름으로"))).toHaveLength(1);
			expect(hint.msg.buttons?.map((b) => b.label)).toEqual(["허용", "거부"]);
			expect(h.replies.items).toHaveLength(0);
			expect(h.store.rows.get(`${DM}:${shown.ts}`)?.status).toBe("pending");
			expect(await h.answer("2")).toBe(true);
			await h.expectReply("s1", { value: "거부" });
		});

		test("multi-select (Done row last): outside text is refused like a select without an Other row", async () => {
			h.send({ method: "select", id: "m1", title: "여럿", options: ["a", "b", "✓ Done selecting"] });
			expect(await h.answerAfter(1, "둘 다 아님")).toBe(false);
			expect(await h.answer("3")).toBe(true);
			await h.expectReply("m1", { value: "✓ Done selecting" });
		});

		test("a text held behind the Other row is dropped when the next dialog is not an input, the turn ends, or 60s pass", async () => {
			const pick = async (id: string) => {
				h.send({ method: "select", id, title: "고르기", options: [...FOUR, OTHER] });
				await h.requested(h.logs.items.filter((l) => l.includes("choice_requested")).length + 1);
				expect(await h.answer("보류 글")).toBe(true);
				await h.replies.waitFor((r) => r.id === id);
			};
			const dropped = () => h.logs.items.filter((l) => l.includes("dialog_pending_text_dropped")).length;
			// Next dialog is a confirm: the text is dropped, the confirm opens a card.
			await pick("s1");
			h.send({ method: "confirm", id: "c1", title: "진행?", message: "m" });
			await h.requested(2);
			expect(dropped()).toBe(1);
			expect(await h.answer("예")).toBe(true);
			// The turn ends: the held text is dropped; the next input opens a card.
			await pick("s2");
			h.broker.dropInput(ORIGIN.originKey, "turn_ended");
			expect(dropped()).toBe(2);
			h.send({ method: "input", id: "i1", title: "글" });
			expect(await h.answerAfter(4, "글")).toBe(true);
			await h.replies.waitFor((r) => r.id === "i1");
			// 60 seconds later the text is stale: the input opens a card.
			await pick("s3");
			clock.t += 60_001;
			h.send({ method: "input", id: "i2", title: "글" });
			await h.requested(6);
			expect(dropped()).toBe(3);
			expect(h.replies.items.filter((r) => r.id === "i2")).toHaveLength(0);
		});

		test("a required multi-select has no Done row: selectionMarker checkbox still refuses outside text, even with an Other-looking last row", async () => {
			h.send({ method: "select", id: "m1", title: "여럿", options: ["a", "b", OTHER], selectionMarker: "checkbox" });
			expect(await h.answerAfter(1, "둘 다 아님")).toBe(false);
			expect(h.replies.items).toHaveLength(0);
			expect(await h.answer("1")).toBe(true);
			await h.expectReply("m1", { value: "a" });
		});

		test("a blank text never picks the Other row: it is refused and the card stays open", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: [...FOUR, OTHER] });
			expect(await h.answerAfter(1, "   ")).toBe(false);
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(await h.answer("5")).toBe(true);
			await h.expectReply("s1", { value: OTHER });
		});

		test("select with an Other row: an out-of-range number is refused, not taken as Other free text", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: [...FOUR, OTHER] });
			await h.card(true);
			expect(await h.answerAfter(1, "9")).toBe(false);
			expect(await h.answer("0")).toBe(false);
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			const hint = await h.port.writes.waitFor(
				(w) => w.kind === "edit" && w.msg.text.includes("번호나 선택지 이름으로"),
			);
			expect(h.port.writes.items.filter((w) => w.msg.text.includes("번호나 선택지 이름으로"))).toHaveLength(1);
			expect(hint.msg.buttons?.map((b) => b.label)).toEqual([...FOUR, OTHER]);
			// In-range numbers still pick their option, and outside text still picks Other.
			expect(await h.answer("2")).toBe(true);
			await h.expectReply("s1", { value: "b" });
			h.send({ method: "select", id: "s2", title: "고르기", options: [...FOUR, OTHER] });
			expect(await h.answerAfter(2, "분석부터 보여줘")).toBe(true);
			await h.expectReply("s2", { value: OTHER });
		});

		test("a held text is only used by an input of the same turn (opRef)", async () => {
			const ask = (opRef: string, request: Parameters<typeof answerDialog>[2]) =>
				answerDialog(h.broker, { ...ORIGIN, opRef }, request, new AbortController().signal);
			const select = ask("op-1", { method: "select", id: "s1", title: "t", options: [...FOUR, OTHER] });
			expect(await h.answerAfter(1, "글")).toBe(true);
			expect(await select).toEqual({ value: OTHER });
			void ask("op-2", { method: "input", id: "i1", title: "t" });
			await h.requested(2);
			expect(h.logs.items.some((l) => l.includes("dialog_pending_text_dropped") && l.includes("other_turn"))).toBe(
				true,
			);
		});

		test("a held text never answers a secret input", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: [...FOUR, OTHER] });
			expect(await h.answerAfter(1, "비번은 hunter2")).toBe(true);
			await h.replies.waitFor((r) => r.id === "s1");
			h.send({ method: "input", id: "i1", title: "토큰", secret: true });
			await h.expectReply("i1", { cancelled: true });
		});

		test("confirm: 예 answers confirmed true, 아니오 answers confirmed false", async () => {
			h.send({ method: "confirm", id: "c1", title: "계속할까요", message: "테스트가 2개 실패합니다" });
			const first = await h.card(true);
			expect(first.msg.buttons?.map((b) => b.label)).toEqual(["예", "아니오"]);
			expect(h.click(first.msg.buttons?.[0])).toBe(true);
			await h.expectReply("c1", { confirmed: true });
			h.send({ method: "confirm", id: "c2", title: "계속할까요", message: "다시" });
			const second = await h.card(true, first.ts);
			expect(h.click(second.msg.buttons?.[1])).toBe(true);
			await h.expectReply("c2", { confirmed: false });
		});

		test("input: a reply in the card's thread answers { value }; editor takes the conversation reply", async () => {
			h.send({ method: "input", id: "i1", title: "브랜치 이름", placeholder: "feature/..." });
			const posted = await h.card(false);
			expect(posted.msg.text).toContain("이 스레드에 답장해 주세요");
			expect(posted.msg.text).toContain("까지 답이 없으면 취소로 처리됩니다");
			await h.requested(1);
			expect(h.cardReply(posted.ts, "700000000000000301", "feature/ask")).toEqual({ kind: "settled" });
			await h.expectReply("i1", { value: "feature/ask" });
			// A later reply in the closed card's thread goes back to the asking conversation.
			expect(h.cardReply(posted.ts, "700000000000000302", "late")).toEqual({
				kind: "route",
				originKey: ORIGIN.originKey,
			});
			h.send({ method: "editor", id: "e1", title: "커밋 메시지", prefill: "wip" });
			expect(await h.answerAfter(2, "feat: ask cards")).toBe(true);
			await h.expectReply("e1", { value: "feat: ask cards" });
		});

		test("secret input: the card warns and omp gets cancelled at once", async () => {
			h.send({ method: "input", id: "s1", title: "API 키", secret: true });
			const posted = await h.card(false);
			expect(posted.msg.text).toContain("비밀값은 채팅에 쓰지 마세요");
			await h.expectReply("s1", { cancelled: true });
			expect((await h.finalEdit(posted.ts)).msg.text).toContain("🚫 취소됨");
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(0);
		});

		test("deadline: a select times out cancelled; a confirm times out as 아니오, which is what omp reads", async () => {
			h.send({ method: "select", id: "t1", title: "고르기", options: ["A", "B"], timeout: 30_000 });
			const shown = await h.card(true);
			// The card's deadline comes just before omp's own timeout.
			expect(armedDelays(h.timers)).toEqual([29_000]);
			h.timers.fireAll();
			await h.expectReply("t1", { cancelled: true, timedOut: true });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("⌛ 시간 초과: 취소로 처리됨");

			h.send({ method: "confirm", id: "t2", title: "계속할까요", message: "?", timeout: 30_000 });
			const confirm = await h.card(true, shown.ts);
			expect(confirm.msg.buttonsNote).toContain("까지 답이 없으면 아니오로 처리됩니다");
			h.timers.fireAll();
			await h.expectReply("t2", { cancelled: true, timedOut: true });
			expect((await h.finalEdit(confirm.ts)).msg.text).toContain("⌛ 시간 초과: 아니오로 처리됨");
		});

		test("ask deadline, nothing answered: omp gets the timeout itself (with or without a recommendation)", async () => {
			let previous: string | undefined;
			for (const [id, recommended, picked] of [
				["t1", 1, "1) prod · 2) on"],
				["t2", undefined, "1) dev · 2) on"],
			] as const) {
				h.ask(id, [
					q(1, "환경", ["dev", "prod"], recommended === undefined ? {} : { recommended }),
					q(2, "알림", ["on", "off"], { multi: true }),
				]);
				const ask = await h.card(true, previous);
				previous = ask.ts;
				expect(ask.msg.buttonsNote).toContain("추천(없으면 1번) 선택지로 처리됩니다");
				h.timers.fireAll();
				await h.expectReply(id, { cancelled: true, timedOut: true });
				const final = (await h.finalEdit(ask.ts)).msg.text;
				expect(final).toContain(`⌛ 시간 초과: 추천(없으면 1번) 선택지로 자동 선택 — ${picked}`);
				expect(final).not.toContain("취소");
			}
		});

		/** q1 is answered (prod) by a click, then the deadline passes: q2 and q3 are filled the way omp would. */
		const partlyAnswered = async (id: string, q2: Record<string, unknown>, q3: Record<string, unknown>) => {
			h.ask(id, [q(1, "환경", ["dev", "prod"]), q(2, "알림", ["on", "off"], q2), q(3, "로그", ["short", "long"], q3)]);
			const ask = await h.card(true);
			expect(h.click(ask.msg.buttons?.[1])).toBe(true);
			await h.edited(ask.ts, "→ prod");
			h.timers.fireAll();
			await h.expectReply(id, selected(["prod"], ["off"], ["short"]));
			expect((await h.finalEdit(ask.ts)).msg.text).toContain("자동 선택 — 1) prod · 2) off · 3) short");
		};

		test("ask deadline, partly answered: the owner's answers stay, the rest take recommended ?? 0", () =>
			partlyAnswered("t3", { recommended: 1 }, { multi: true }));

		test("ask deadline, partly answered: an out-of-range recommended is clamped like omp's own fallback", () =>
			partlyAnswered("t3c", { recommended: 5 }, { recommended: -2 }));

		test("ask: each question's recommended button is primary (Discord PRIMARY=1), the rest default, kept on redraw", async () => {
			h.ask("r1", [
				q(1, "환경", ["dev", "prod"], { recommended: 1 }),
				q(2, "알림", ["on", "off"], { recommended: 0 }),
				q(3, "로그", ["short", "long"]),
			]);
			const ask = await h.card(true);
			const styles = (buttons: readonly ActionButton[] | undefined) => (buttons ?? []).map((b) => b.style);
			expect(ask.msg.buttons?.map((b) => b.label)).toEqual([
				"1. dev",
				"1. prod",
				"2. on",
				"2. off",
				"3. short",
				"3. long",
			]);
			expect(styles(ask.msg.buttons)).toEqual([undefined, "primary", "primary", undefined, undefined, undefined]);
			// Discord draws that style as button style 1 (primary) and 2 (the rest).
			// buttonRows returns the wire shape as unknown[]: Action Rows of buttons with a numeric style.
			const rows = buttonRows(ask.msg.buttons ?? []) as Array<{ components: Array<{ style: number }> }>;
			expect(rows.flatMap((row) => row.components.map((c) => c.style))).toEqual([2, 1, 1, 2, 2, 2]);
			// A partial answer redraws the card: the emphasis stays.
			expect(h.click(ask.msg.buttons?.[0])).toBe(true);
			const redrawn = await h.edited(ask.ts, "→ dev");
			expect(styles(redrawn.msg.buttons)).toEqual(styles(ask.msg.buttons));
			h.timers.fireAll();
			await h.replies.waitFor((r) => r.id === "r1");
		});

		test("select and confirm carry no recommendation: every button keeps the default style", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: ["A", "B"] });
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.style)).toEqual([undefined, undefined]);
			expect(h.click(shown.msg.buttons?.[0])).toBe(true);
			await h.replies.waitFor((r) => r.id === "s1");
		});

		// the deadline line threw RangeError for an unrepresentable date, so no card.
		test("ask with timeout Number.MAX_SAFE_INTEGER still shows its card; the deadline is cut to the timer's limit", async () => {
			h.send({ method: "ask", id: "h1", questions: [q(1, "환경", ["dev", "prod"])], timeout: Number.MAX_SAFE_INTEGER });
			const ask = await h.card(true);
			expect(ask.msg.buttons?.map((b) => b.label)).toEqual(["dev", "prod"]);
			expect(ask.msg.buttonsNote).toMatch(/^⏳ \d\d:\d\d까지 답이 없으면 /);
			// setTimeout fires at once past 2^31-1 ms, which would end the card as soon as it shows.
			expect(armedDelays(h.timers)).toEqual([2 ** 31 - 1]);
			expect(h.click(ask.msg.buttons?.[1])).toBe(true);
			await h.expectReply("h1", selected(["prod"]));
		});

		test("omp's cancel ends the waiting card; a later click writes nothing to omp", async () => {
			h.send({ method: "select", id: "x1", title: "고르기", options: ["A", "B"] });
			const shown = await h.card(true);
			h.send({ method: "cancel", id: "x-cancel", targetId: "x1" });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("🚫 취소됨");
			expect(h.click(shown.msg.buttons?.[0])).toBe(false);
			await h.answered[0];
			// A later dialog is answered normally; its reply is the only one ever written.
			h.send({ method: "confirm", id: "x2", title: "다음", message: "?" });
			const next = await h.card(true, shown.ts);
			expect(h.click(next.msg.buttons?.[0])).toBe(true);
			await h.replies.waitFor((r) => r.id === "x2");
			expect(h.replies.items).toEqual([reply("x2", { confirmed: true })]);
		});

		test("ask: a button answers the single-select question, a reply fills the multi one", async () => {
			h.ask("a1", [
				q(1, "어디로?", ["dev", "prod"], { header: "배포" }),
				q(2, "무엇을 알릴까?", ["discord", "mail", "sms"], { multi: true }),
			]);
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["1. dev", "1. prod"]);
			expect(shown.msg.text).toContain("번호를 쉼표로 답장해 주세요");
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			// The card stays open for the multi question; its buttons stay as drawn (a click's index never changes meaning).
			const partial = await h.edited(shown.ts, "→ prod");
			expect(partial.msg.buttons?.map((b) => b.actionId)).toEqual(shown.msg.buttons?.map((b) => b.actionId));
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(await h.answer("1, 3")).toBe(true);
			await h.expectReply("a1", selected(["prod"], ["discord", "sms"]));
			h.ask("a2", [q(1, "이름?", ["기본"])]);
			await h.card(true, shown.ts);
			expect(await h.answer("직접 지을게요")).toBe(true);
			await h.expectReply("a2", { answers: [{ id: "q1", selectedOptions: [], customInput: "직접 지을게요" }] });
		});

		test("ask multi: a multi-word label is picked by name when comma-separated; space-separated numbers still work", async () => {
			const questions = [q(1, "무엇을 고를까?", ["Run tests", "Cache", "Deploy"], { multi: true })];
			h.ask("m1", questions);
			expect(await h.answerAfter(1, "Run tests, Cache")).toBe(true);
			await h.expectReply("m1", selected(["Run tests", "Cache"]));
			h.ask("m2", questions);
			expect(await h.answerAfter(2, "1 3")).toBe(true);
			await h.expectReply("m2", selected(["Run tests", "Deploy"]));
		});

		test("ask multi: a label containing a comma is picked by name as one option", async () => {
			h.ask("m3", [q(1, "무엇을 고를까?", ["A, B", "C"], { multi: true })]);
			expect(await h.answerAfter(1, "A, B")).toBe(true);
			await h.expectReply("m3", selected(["A, B"]));
		});

		test("ask multi: a partly-valid reply keeps the valid picks and puts only the rest into customInput", async () => {
			const questions = [q(1, "무엇을 알릴까?", ["discord", "mail", "sms"], { multi: true })];
			h.ask("p1", questions);
			expect(await h.answerAfter(1, "1, 푸시")).toBe(true);
			await h.expectReply("p1", { answers: [{ id: "q1", selectedOptions: ["discord"], customInput: "푸시" }] });
			h.ask("p2", questions);
			expect(await h.answerAfter(2, "푸시, 전화")).toBe(true);
			await h.expectReply("p2", { answers: [{ id: "q1", selectedOptions: [], customInput: "푸시, 전화" }] });
		});

		test("ask: a question with zero options is cancelled at once, without a card", async () => {
			h.ask("e1", [q(1, "어디로?", [])]);
			await h.expectReply("e1", { cancelled: true });
			expect(h.port.writes.items).toHaveLength(0);
		});

		test("ask: a blank reply answers nothing and the question stays open", async () => {
			h.ask("b1", [q(1, "어디로?", ["dev", "prod"])]);
			await h.card(true);
			expect(await h.answerAfter(1, "   ")).toBe(true);
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(await h.answer("2")).toBe(true);
			await h.expectReply("b1", selected(["prod"]));
		});

		test("ask single: a bare out-of-range number is refused and the question stays open", async () => {
			h.ask("n1", [q(1, "어디로?", ["dev", "prod"])]);
			await h.card(true);
			expect(await h.answerAfter(1, "9")).toBe(false);
			expect(await h.answer("0")).toBe(false);
			expect(await h.answer("3")).toBe(false);
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			const hint = await h.port.writes.waitFor(
				(w) => w.kind === "edit" && w.msg.text.includes("번호나 선택지 이름으로"),
			);
			expect(h.port.writes.items.filter((w) => w.msg.text.includes("번호나 선택지 이름으로"))).toHaveLength(1);
			expect(hint.msg.buttons?.map((b) => b.label)).toEqual(["dev", "prod"]);
			expect(await h.answer("2")).toBe(true);
			await h.expectReply("n1", selected(["prod"]));
			h.ask("n2", [q(1, "무엇을 알릴까?", ["discord", "mail", "sms"], { multi: true })]);
			expect(await h.answerAfter(2, "9")).toBe(false);
			expect(h.replies.items.filter((r) => r.id === "n2")).toHaveLength(0);
			expect(await h.answer("1, 2")).toBe(true);
			await h.expectReply("n2", selected(["discord", "mail"]));
		});

		test("ask single: a numeric label is answerable by typing the label", async () => {
			h.ask("y4", [q(1, "연도?", ["2023", "2024"])]);
			await h.card(true);
			expect(await h.answerAfter(1, "2024")).toBe(true);
			await h.expectReply("y4", selected(["2024"]));
		});

		test("ask: a double click on one button answers only its own question; the other stays open", async () => {
			h.ask("d1", [q(1, "환경", ["dev", "prod"]), q(2, "알림", ["a", "b"])]);
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["1. dev", "1. prod", "2. a", "2. b"]);
			expect(h.click(shown.msg.buttons?.[0])).toBe(true);
			await h.edited(shown.ts, "→ dev");
			// The same button again (the card's buttons were drawn once): it must not answer q2.
			h.click(shown.msg.buttons?.[0]);
			expect(await h.answer("2")).toBe(true);
			await h.expectReply("d1", selected(["dev"], ["b"]));
		});

		test("ask: buttons stop at 25 per card; the overflowing question is answered by number", async () => {
			const questions = [1, 2, 3, 4, 5, 6].map((n) => q(n, `질문${n}`, ["a", "b", "c", "d", "e"]));
			h.ask("b1", questions);
			const shown = await h.card(true);
			expect(shown.msg.buttons).toHaveLength(25);
			expect(new Set(shown.msg.buttons?.map((b) => b.label.split(".")[0]))).toEqual(new Set(["1", "2", "3", "4", "5"]));
			const blocks = shown.msg.text.split("\n\n");
			expect(blocks[5]).toStartWith("*Q6. 질문6*");
			expect(blocks[5]).toEndWith("\n번호로 답장해 주세요");
			expect(blocks[4]).toEndWith("\n버튼을 누르거나 번호로 답장해 주세요");
		});

		test("select: a conversation message right behind the closing click is handed back unread, not dropped", async () => {
			h.send({ method: "select", id: "s1", title: "고르기", options: ["A", "B"] });
			const shown = await h.card(true);
			expect(h.click(shown.msg.buttons?.[0])).toBe(true);
			// Still open when it arrives (queued behind the click), so the card takes it — then closes without reading it.
			const taken = h.answer("2");
			expect(await taken).toBe(false);
			await h.expectReply("s1", { value: "A" });
			expect(h.logs.items.some((line) => line.includes("choice_reply_unread"))).toBe(true);
		});

		test("a card answered by a reply in its thread keeps that reply's ts; its backfill replay is a duplicate", async () => {
			h.send({ method: "input", id: "i1", title: "브랜치 이름" });
			const posted = await h.card(false);
			await h.requested(1);
			expect(h.cardReply(posted.ts, "700000000000000307", "feature/x")).toEqual({ kind: "settled" });
			await h.replies.waitFor((r) => r.id === "i1");
			await h.finalEdit(posted.ts);
			expect(h.store.rows.get(`${DM}:${posted.ts}`)).toMatchObject({
				status: "replied",
				replyTs: "700000000000000307",
			});
			expect(h.cardReply(posted.ts, "700000000000000307", "feature/x")).toEqual({ kind: "duplicate" });
		});

		test("a restart rewrites a left-open choice card under ❓, an approval card under 🔐 승인 요청", async () => {
			h.send({ method: "select", id: "r1", title: "고르기", options: ["A", "B"] });
			const choice = await h.card(true);
			const abort = new AbortController();
			const approval = h.broker.ask(DM, "main에 push", { signal: abort.signal });
			const approvalCard = await h.card(true, choice.ts);
			expect(await h.reboot().expireStale(false)).toBe(2);
			const expiredChoice = await h.finalEdit(choice.ts);
			expect(expiredChoice.msg.text).toStartWith("❓ 질문\n");
			expect(expiredChoice.msg.text).toContain("데몬 재시작으로 만료됨");
			const expiredApproval = await h.finalEdit(approvalCard.ts);
			expect(expiredApproval.msg.text).toStartWith("🔐 승인 요청\n");
			abort.abort();
			await approval;
		});

		test("two open cards: a conversation reply answers neither", async () => {
			h.send({ method: "input", id: "i1", title: "첫째" });
			h.send({ method: "input", id: "i2", title: "둘째" });
			expect(await h.answerAfter(2, "뭐든")).toBe(false);
		});

		test("a daemon restart expires a choice card left open, like an approval card", async () => {
			h.send({ method: "select", id: "r1", title: "고르기", options: ["A", "B"] });
			const shown = await h.card(true);
			expect(await h.reboot().expireStale(false)).toBe(1);
			const expired = await h.finalEdit(shown.ts);
			expect(expired.msg.text).toContain("재시작으로 만료됨");
		});
	});

	describe("a card write that fails behind an answer does not lose the answer", () => {
		/** The next card edit throws before it returns a promise: an error inside the open card, not a refused Discord call. */
		const breakNextEdit = () => {
			const edit = h.port.edit.bind(h.port);
			h.port.edit = () => {
				h.port.edit = edit;
				throw new Error("card broke");
			};
		};
		const broke = () => h.logs.items.filter((line) => line.includes("choice_card_write_failed")).length;

		for (const noAutoPick of [false, true]) {
			describe(`noAutoPick: ${noAutoPick}`, () => {
				beforeEach(() => {
					h = harness("Asia/Seoul", { ...ORIGIN, noAutoPick });
				});

				test("the last answer of an ask, a form, a select, a confirm and an input", async () => {
					const two = ["x", "y"];
					const dialogs: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
						[{ method: "ask", questions: [q(1, "A?", two, { recommended: 0 })] }, "2", selected(["y"])],
						[{ method: "form", html: '<form><input name="memo"></form>' }, "그대로", { data: { memo: "그대로" } }],
						[{ method: "form", html: '<form><input name="memo"></form>' }, "취소", { cancelled: true }],
						[{ method: "select", title: "A?", options: two }, "2", { value: "y" }],
						[{ method: "confirm", title: "A?", message: "?" }, "예", { confirmed: true }],
						[{ method: "input", title: "A?" }, "글", { value: "글" }],
					];
					for (const [n, [frame, text, body]] of dialogs.entries()) {
						h.send({ id: `w${n}`, ...frame });
						await h.requested(n + 1);
						breakNextEdit();
						expect(await h.answer(text)).toBe(true);
						await h.expectReply(`w${n}`, body);
						expect(broke()).toBe(n + 1);
					}
				});

				test("between two questions: the card goes on and takes the second answer", async () => {
					h.ask("w1", [q(1, "A?", ["x", "y"], { recommended: 0 }), q(2, "B?", ["m", "n"])]);
					const shown = await h.card(true);
					breakNextEdit();
					expect(h.click(shown.msg.buttons?.[1])).toBe(true);
					expect(h.click(shown.msg.buttons?.[2])).toBe(true);
					await h.expectReply("w1", selected(["y"], ["m"]));
					expect(broke()).toBe(1);
				});
			});
		}

		test("noAutoPick, the deadline after a failed write: the given answers stay, the rest get the notice", async () => {
			h = harness("Asia/Seoul", { ...ORIGIN, noAutoPick: true });
			h.ask("w1", [q(1, "A?", ["x", "y"], { recommended: 0 }), q(2, "B?", ["m", "n"])]);
			await h.requested(1);
			breakNextEdit();
			expect(await h.answer("2")).toBe(true);
			await h.logs.waitFor((line) => line.includes("choice_card_write_failed"));
			h.timers.fireAll();
			const held = { id: "q2", selectedOptions: [], customInput: HOLD_NOTICE };
			await h.expectReply("w1", { answers: [{ id: "q1", selectedOptions: ["y"] }, held] });

			h.send({ method: "form", id: "w2", html: '<form><input name="a"><input name="b"></form>' });
			await h.requested(2);
			breakNextEdit();
			expect(await h.answer("하나")).toBe(true);
			await h.logs.waitFor(() => broke() === 2);
			h.timers.fireAll();
			await h.expectReply("w2", { data: { a: "하나", b: HOLD_NOTICE } });
			expect(h.store.autoChoices).toEqual([]);
		});
	});

	describe("a card of a turn the owner did not start (noAutoPick): the deadline picks nothing", () => {
		beforeEach(() => {
			h = harness("Asia/Seoul", { ...ORIGIN, noAutoPick: true });
		});

		const notice = (n: number) => ({ id: `q${n}`, selectedOptions: [], customInput: HOLD_NOTICE });
		const HTML =
			'<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label><label><input type="radio" name="db" value="pg"> Postgres</label>' +
			'<fieldset><legend>Features</legend><label><input type="checkbox" name="features" value="auth" checked> Auth</label><label><input type="checkbox" name="features" value="cache"> Cache</label></fieldset>' +
			'<label>Region <select name="region"><option value="kr" selected>KR</option><option value="us">US</option></select></label>' +
			'<label><input type="checkbox" name="tests" value="yes" checked> Run tests</label>' +
			'<label>Name <input name="svc" value="web" required></label></form>';

		test("ask, nothing answered: every question gets the notice, no option and no auto_choices row", async () => {
			h.ask("h1", [q(1, "A?", ["x", "y"], { recommended: 1 }), q(2, "B?", ["m", "n"], { multi: true })]);
			const shown = await h.card(true);
			expect(shown.msg.buttonsNote).toContain("까지 답이 없으면 보류로 처리됩니다");
			h.timers.fireAll();
			await h.expectReply("h1", { answers: [notice(1), notice(2)] });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("⌛ 시간 초과: 보류 — 자동으로 고르지 않았습니다");
			expect(h.store.autoChoices).toEqual([]);
		});

		test("the time the card post took comes out of the card's deadline", async () => {
			const post = h.port.post.bind(h.port);
			h.port.post = (target, msg) => {
				clock.t += 400;
				return post(target, msg);
			};
			h.send({ method: "ask", id: "h9", questions: [q(1, "A?", ["x", "y"])], timeout: 30_000 });
			await h.card(true);
			expect(h.timers.delays).toEqual([28_600]);
		});

		test("ask, partly answered: the owner's answer stays, the rest get the notice", async () => {
			h.ask("h2", [q(1, "A?", ["x", "y"]), q(2, "B?", ["m", "n"], { recommended: 1 })]);
			const shown = await h.card(true);
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			await h.edited(shown.ts, "→ y");
			h.timers.fireAll();
			await h.expectReply("h2", { answers: [{ id: "q1", selectedOptions: ["y"] }, notice(2)] });
			expect(h.store.autoChoices).toEqual([]);
		});

		// omp refuses a free text on a select or a lone checkbox, so those are left out: nothing checked.
		test("form, nothing answered: the notice fills what takes free text, the other fields are left out", async () => {
			h.send({ method: "form", id: "h3", html: HTML, timeout: 30_000 });
			const shown = await h.card(true);
			expect(shown.msg.buttonsNote).toContain("까지 답이 없으면 보류로 처리됩니다");
			h.timers.fireAll();
			await h.expectReply("h3", { data: { db: HOLD_NOTICE, features: [HOLD_NOTICE], svc: HOLD_NOTICE } });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("⌛ 시간 초과: 보류 — 자동으로 고르지 않았습니다");
			expect(h.store.autoChoices).toEqual([]);
		});

		test("form, partly answered: the owner's answer stays, no default is taken for the rest", async () => {
			h.send({ method: "form", id: "h4", html: HTML, timeout: 30_000 });
			const shown = await h.card(true);
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			await h.edited(shown.ts, "→ Postgres");
			h.timers.fireAll();
			await h.expectReply("h4", { data: { db: "pg", features: [HOLD_NOTICE], svc: HOLD_NOTICE } });
			expect(h.store.autoChoices).toEqual([]);
		});

		// Left out, the fields would reach the model as the owner's empty answer (an unchecked box): omp refuses these.
		test("form with no field that takes free text: the notice goes where omp refuses it", async () => {
			const only =
				'<form><label><input type="checkbox" name="keep" value="yes" checked> Keep</label><label>Region <select name="region"><option value="kr">KR</option></select></label></form>';
			h.send({ method: "form", id: "h7", html: only, timeout: 30_000 });
			await h.card(true);
			h.timers.fireAll();
			await h.expectReply("h7", { data: { keep: HOLD_NOTICE } });

			h.send({ method: "form", id: "h8", html: only, timeout: 30_000 });
			const shown = await h.card(true, (await h.card(true)).ts);
			expect(h.click(shown.msg.buttons?.find((b) => b.label.endsWith("아니오")))).toBe(true);
			await h.edited(shown.ts, "→ 아니오");
			h.timers.fireAll();
			await h.expectReply("h8", { data: { region: `${HOLD_NOTICE} 오너가 답한 것: Keep: 아니오` } });
			expect(h.store.autoChoices).toEqual([]);
		});

		test("form refused by omp: a typed answer goes along in full, a field nobody could pick in does not", async () => {
			const form =
				'<form><label>Memo <input name="memo"></label><label>Zone <select name="zone"><option value="a" disabled>A</option></select></label><label><input type="checkbox" name="keep" value="yes"> Keep</label></form>';
			const typed = "긴 답 ".repeat(40).trim();
			h.send({ method: "form", id: "h10", html: form, timeout: 30_000 });
			const shown = await h.card(true);
			expect(await h.answerAfter(1, typed)).toBe(true);
			await h.edited(shown.ts, "긴 답 긴 답");
			h.timers.fireAll();
			await h.expectReply("h10", { data: { memo: typed, keep: `${HOLD_NOTICE} 오너가 답한 것: Memo: ${typed}` } });
		});

		test("cards cut by a restart end without picking anything", async () => {
			h.ask("h5", [q(1, "A?", ["x", "y"], { recommended: 0 })]);
			await h.requested(1);
			h.send({ method: "form", id: "h6", html: HTML });
			await h.requested(2);
			expect(await h.broker.cancelForRestart()).toBe(2);
			h.broker.settleCutWaits();
			await h.expectReply("h5", { answers: [notice(1)] });
			await h.expectReply("h6", { data: { db: HOLD_NOTICE, features: [HOLD_NOTICE], svc: HOLD_NOTICE } });
			expect(h.store.autoChoices).toEqual([]);
		});
	});

	test("the time passed before the card is posted comes out of omp's timeout, never below zero", () => {
		const request: OmpDialogRequest = { method: "ask", id: "t", questions: [], timeout: 30_000 };
		expect(deadlineOf(withElapsed(request, 4_000))).toBe(25_000);
		expect(withElapsed(request, 40_000)).toMatchObject({ timeout: 0 });
		expect(withElapsed({ method: "ask", id: "t", questions: [] }, 4_000)).not.toHaveProperty("timeout");
	});

	test("the card deadline is HH:MM in the configured timezone (America/New_York)", async () => {
		// clock = 2027-01-15T08:00:00Z; the card closes 29 s later: 03:00 in New York (EST), 17:00 in Seoul.
		const ny = harness("America/New_York");
		ny.send({ method: "confirm", id: "tz1", title: "계속할까요", message: "?", timeout: 30_000 });
		const card = await ny.card(true);
		expect(card.msg.buttonsNote).toStartWith("⏳ 03:00까지 답이 없으면 아니오로 처리됩니다");
		ny.timers.fireAll();
	});

	// omp 19.1 `ask` forms: the card is `answerForm` (src/safety/form-choice.ts); data shapes follow omp's
	// `parseFormDialogResponse` (see test/omp-form.test.ts).
	describe("omp 19.1 form dialogs on choice cards", () => {
		const FORM = `<form>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
<label><input type="checkbox" name="tests" value="yes"> Run tests</label>
<fieldset><legend>Features</legend>
<label><input type="checkbox" name="features" value="auth"> Auth</label>
<label><input type="checkbox" name="features" value="cache"> Cache</label>
</fieldset>
<label>Replicas <input type="number" name="replicas" min="1" max="5"></label>
<label>Service name <input name="svc" required></label>
</form>`;
		const form = (id: string, html: string) => h.send({ method: "form", id, html });

		test("buttons, replies and a re-asked rule violation fill every field and answer { data }", async () => {
			form("f1", FORM);
			const shown = await h.card(true);
			// Buttons: single choice (one per option) and the lone checkbox as yes/no; the rest is answered by reply.
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["1. SQLite", "1. Postgres", "2. 예", "2. 아니오"]);
			const text = shown.msg.text;
			expect(text).toContain("1. SQLite (추천)");
			expect(text).not.toContain("2. Postgres (추천)");
			// A field without a default shows no recommendation, and a text field never speaks of numbers.
			const block = (n: number) => text.split("\n\n")[n - 1] ?? "";
			expect(block(3)).not.toContain("(추천)");
			expect(block(4)).toContain("숫자를 적어 주세요 (1~5)");
			expect(block(4)).not.toContain("번호");
			expect(block(5)).not.toContain("번호");
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			expect(h.click(shown.msg.buttons?.[2])).toBe(true);
			await h.edited(shown.ts, "→ 예");
			expect(await h.answer("1, 2")).toBe(true);
			await h.edited(shown.ts, "→ Auth, Cache");
			expect(await h.answer("9")).toBe(true);
			const warned = await h.edited(shown.ts, "⚠️ Replicas: 5 이하여야 합니다");
			expect(warned.msg.text).toContain("*Q4. Replicas*");
			expect(await h.answer("3")).toBe(true);
			await h.edited(shown.ts, "→ 3");
			expect(await h.answer("web")).toBe(true);
			await h.expectReply("f1", {
				data: { db: "pg", tests: "yes", features: ["auth", "cache"], replicas: 3, svc: "web" },
			});
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("✅ 답:");
		});

		test("form array choice: a multi-word label is picked by name when comma-separated", async () => {
			form(
				"f7",
				`<form><fieldset><legend>Features</legend>
<label><input type="checkbox" name="features" value="run-tests"> Run tests</label>
<label><input type="checkbox" name="features" value="cache"> Cache</label>
<label><input type="checkbox" name="features" value="deploy"> Deploy</label>
</fieldset></form>`,
			);
			const posted = await h.card(false);
			expect(posted.msg.buttons).toBeUndefined();
			expect(await h.answerAfter(1, "Run tests, Cache")).toBe(true);
			await h.expectReply("f7", { data: { features: ["run-tests", "cache"] } });
		});

		test("form array choice: a label containing a comma is picked by name as one option", async () => {
			form(
				"f11",
				`<form><fieldset><legend>Features</legend>
<label><input type="checkbox" name="features" value="a-b"> A, B</label>
<label><input type="checkbox" name="features" value="c"> C</label>
</fieldset></form>`,
			);
			const posted = await h.card(false);
			expect(posted.msg.buttons).toBeUndefined();
			expect(await h.answerAfter(1, "A, B")).toBe(true);
			await h.expectReply("f11", { data: { features: ["a-b"] } });
		});

		test("a reply naming no option is refused with a ⚠️ line and the field is asked again", async () => {
			form(
				"f2",
				`<form><p>Pick</p>${["a", "b", "c", "d", "e", "f"].map((v) => `<label><input type="radio" name="x" value="${v}"> ${v}</label>`).join("")}</form>`,
			);
			const posted = await h.card(false);
			expect(posted.msg.buttons).toBeUndefined();
			expect(await h.answerAfter(1, "9")).toBe(true);
			await h.edited(posted.ts, "⚠️ Pick: 없는 번호입니다(1~6)");
			expect(await h.answer("6")).toBe(true);
			await h.expectReply("f2", { data: { x: "f" } });
		});

		test("a click on 아니오 for a required lone checkbox is refused with a ⚠️ line instead of cancelling the form", async () => {
			form(
				"f8",
				`<form><label><input type="checkbox" name="tests" value="yes" required> Run tests</label><label>Service name <input name="svc" required></label></form>`,
			);
			const shown = await h.card(true);
			expect(shown.msg.buttons?.map((b) => b.label)).toEqual(["1. 예", "1. 아니오"]);
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			const warned = await h.edited(shown.ts, "⚠️ Run tests: 필수 항목입니다");
			expect(warned.msg.text).toContain("*Q1. Run tests (필수)*");
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(h.click(shown.msg.buttons?.[0])).toBe(true);
			await h.edited(shown.ts, "→ 예");
			expect(await h.answer("web")).toBe(true);
			await h.expectReply("f8", { data: { tests: "yes", svc: "web" } });
		});

		test("a pattern violation is refused and asked again; `-` keeps the field's default", async () => {
			form(
				"f3",
				`<form><label>Slug <input name="slug" pattern="[a-z]+" value="abc"></label><label>Note <input name="note" value="hi"></label></form>`,
			);
			const posted = await h.card(false);
			expect(posted.msg.text).toContain("(기본값: abc)");
			expect(await h.answerAfter(1, "ABC1")).toBe(true);
			await h.edited(posted.ts, "⚠️ Slug: 형식에 맞지 않습니다");
			expect(await h.answer("-")).toBe(true);
			await h.edited(posted.ts, "→ abc");
			expect(await h.answer("bye")).toBe(true);
			await h.expectReply("f3", { data: { slug: "abc", note: "bye" } });
		});

		test("deadline, nothing answered: cancelled+timedOut, card shows defaults and ledger records auto_choices", async () => {
			h.send({ method: "form", id: "f4", html: FORM, timeout: 30_000 });
			const shown = await h.card(true);
			h.timers.fireAll();
			await h.expectReply("f4", { cancelled: true, timedOut: true });
			const finalText = (await h.finalEdit(shown.ts)).msg.text;
			expect(finalText).toContain("⌛ 시간 초과: 기본값으로 자동 선택");
			expect(h.store.autoChoices.map((row) => [row.question, row.chosen])).toEqual([
				["db", "SQLite"],
				["Run tests", "아니오"],
				["Features", "(없음)"],
				["Replicas", "(빈 답)"],
				["Service name", "(빈 답)"],
			]);
		});

		test("long formText fits within 2850 chars and slides to the first unanswered field", () => {
			const fields = Array.from(
				{ length: 30 },
				(_, i) =>
					`<fieldset><legend>항목 ${i + 1}: ${"긴 설명 문장 ".repeat(14)}</legend><label><input type="radio" name="f${i}" value="a" checked> 선택지 A</label><label><input type="radio" name="f${i}" value="b"> 선택지 B</label></fieldset>`,
			).join("");
			const parsed = parseForm(`<form>${fields}</form>`);
			if (parsed === undefined) throw new Error("form fixture did not parse");
			const answers = parsed.fields.map(() => undefined) as Array<{ checked: number[] } | undefined>;
			const initial = formText(parsed, answers, new Set(), new Map());
			expect(initial.length).toBeLessThanOrEqual(2850);
			expect(initial).toContain("… 외 항목");
			for (let i = 0; i < 25; i++) answers[i] = { checked: [0] };
			const slid = formText(parsed, answers, new Set(), new Map());
			expect(slid.length).toBeLessThanOrEqual(2850);
			expect(slid).toContain("✅ 1~25번 답변 완료");
			expect(slid).toContain("Q26.");
		});

		test("deadline, partly answered: the rest take the form's defaults, the card says so and the ledger gets rows", async () => {
			const html = `<form><label><input type="radio" name="db" value="a" checked> A</label><label><input type="radio" name="db" value="b"> B</label><label>Name <input name="n" value="x"></label></form>`;
			h.send({ method: "form", id: "f5", html, timeout: 30_000 });
			const shown = await h.card(true);
			expect(h.click(shown.msg.buttons?.[1])).toBe(true);
			await h.edited(shown.ts, "→ B");
			h.timers.fireAll();
			await h.expectReply("f5", { data: { db: "b", n: "x" } });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("기본값으로 자동 선택");
			expect(h.store.autoChoices.map((row) => row.chosen)).toEqual(["x"]);
		});

		test("deadline with a required field still empty: no partial data, cancelled+timedOut", async () => {
			const html = `<form><label><input type="radio" name="db" value="a"> A</label><label><input type="radio" name="db" value="b"> B</label><label>Name <input name="n" required></label></form>`;
			h.send({ method: "form", id: "f6", html, timeout: 30_000 });
			const shown = await h.card(true);
			expect(h.click(shown.msg.buttons?.[0])).toBe(true);
			await h.edited(shown.ts, "→ A");
			h.timers.fireAll();
			await h.expectReply("f6", { cancelled: true, timedOut: true });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("Name: 필수 항목입니다");
		});

		test("a required field without a default refuses `-`: it is asked again, and omp gets only what the owner answered", async () => {
			form(
				"f10",
				`<form><p>DB</p><label><input type="radio" name="db" value="a" required> A</label><label><input type="radio" name="db" value="b"> B</label><label>Name <input name="n" required></label></form>`,
			);
			const shown = await h.card(true);
			expect(await h.answer("-")).toBe(true);
			const choice = await h.edited(shown.ts, "⚠️ DB: ");
			expect(choice.msg.text).not.toContain("→");
			expect(await h.answer("2")).toBe(true);
			await h.edited(shown.ts, "→ B");
			expect(await h.answer("-")).toBe(true);
			await h.edited(shown.ts, "⚠️ Name: 필수 항목입니다");
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(await h.answer("web")).toBe(true);
			await h.expectReply("f10", { data: { db: "b", n: "web" } });
		});

		test("ask refuses a list of numbers when one names no option: nothing is picked and the card stays open", async () => {
			h.ask("a10", [q(1, "A?", ["x", "y"], { multi: true }), q(2, "B?", ["m", "n"])]);
			await h.card(true);
			for (const reply of ["1, 9", "0", "3"]) expect(await h.answer(reply)).toBe(false);
			expect(h.replies.items).toHaveLength(0);
			expect(h.broker.openDialogs(ORIGIN.originKey)).toBe(1);
			expect(await h.answer("1, 2")).toBe(true);
			expect(await h.answer("9")).toBe(false);
			expect(await h.answer("n")).toBe(true);
			await h.expectReply("a10", {
				answers: [
					{ id: "q1", selectedOptions: ["x", "y"] },
					{ id: "q2", selectedOptions: ["n"] },
				],
			});
		});

		test("a form the card cannot take (secret input, no named control) is cancelled at once, without a card", async () => {
			form("p1", `<form><input type="password" name="pw"></form>`);
			form("p2", `<form><p>nothing to fill</p></form>`);
			h.send({ method: "form", id: "p3" });
			for (const id of ["p1", "p2", "p3"]) await h.expectReply(id, { cancelled: true });
			expect(h.port.writes.items).toHaveLength(0);
		});

		test("a required choice with no live options cancels at once, without a card", async () => {
			form(
				"f9",
				`<form><label>Region <select name="region" required><option value="us" disabled selected>US</option><option value="eu" disabled>EU</option></select></label><label>Name <input name="svc" required></label></form>`,
			);
			await h.expectReply("f9", { cancelled: true });
			expect(h.port.writes.items).toHaveLength(0);
		});

		test("a non-required choice with no live options does not doom the form", async () => {
			form(
				"f10",
				`<form><label>Region <select name="region"><option value="us" disabled>US</option></select></label><label>Name <input name="svc" required></label></form>`,
			);
			expect(await h.answerAfter(1, "web")).toBe(true);
			await h.expectReply("f10", { data: { svc: "web" } });
		});

		test("single form heading omits question number and does not duplicate (추천)", async () => {
			form(
				"sf1",
				`<form><p>협의 사용</p>
<label><input type="radio" name="c" value="cmp" checked> 비교 후 결정(추천)</label>
<label><input type="radio" name="c" value="rep"> 바로 대체</label>
<label><input type="radio" name="c" value="off"> 끈 채로 둠</label>
</form>`,
			);
			const singleForm = await h.card(true);
			expect(singleForm.msg.text).toContain("*협의 사용*");
			expect(singleForm.msg.text).not.toContain("*1. 협의 사용*");
			expect(singleForm.msg.text).toContain("1. 비교 후 결정(추천)");
			expect(singleForm.msg.text).not.toContain("(추천) (추천)");
			const singleDiscord = mrkdwnToDiscord(singleForm.msg.text);
			expect(singleDiscord).toContain("**협의 사용**");
			expect(singleDiscord).not.toContain("**1.");
			expect(h.click(singleForm.msg.buttons?.[0])).toBe(true);
			await h.replies.waitFor((r) => r.id === "sf1");
		});

		test("single ask heading omits question number and does not duplicate (Recommended)", async () => {
			h.ask("sa1", [q(1, "어떻게 배포할까요?", ["스테이징 (Recommended)", "프로덕션"], { recommended: 0 })]);
			const singleAsk = await h.card(true);
			expect(singleAsk.msg.text).toContain("*어떻게 배포할까요?*");
			expect(singleAsk.msg.text).not.toContain("*1. 어떻게");
			expect(singleAsk.msg.text).toContain("1. 스테이징 (Recommended)");
			expect(singleAsk.msg.text).not.toContain("(Recommended) (추천)");
			expect(mrkdwnToDiscord(singleAsk.msg.text)).toContain("**어떻게 배포할까요?**");
			expect(h.click(singleAsk.msg.buttons?.[0])).toBe(true);
			await h.replies.waitFor((r) => r.id === "sa1");
		});

		test("multi ask headings use QN. so Discord keeps option numbers starting at 1.", async () => {
			h.ask("ma1", [q(1, "환경", ["dev", "prod"]), q(2, "모드", ["fast", "safe"])]);
			const multiAsk = await h.card(true);
			expect(multiAsk.msg.text).toContain("*Q1. 환경*");
			expect(multiAsk.msg.text).toContain("*Q2. 모드*");
			expect(mrkdwnToDiscord(multiAsk.msg.text)).not.toMatch(/\*\*\d+\./);
			h.timers.fireAll();
			await h.replies.waitFor((r) => r.id === "ma1");
		});

		test("text reply to a multi-field form posts visible progress and validation notices, and 취소 cancels the form", async () => {
			form(
				"fn1",
				`<form><fieldset><legend>방식</legend><label><input type="radio" name="fix" value="a" checked> A</label><label><input type="radio" name="fix" value="b"> B</label></fieldset><label><input type="checkbox" name="guard" value="yes" checked> 가드 추가</label></form>`,
			);
			const shown = await h.card(true);
			expect(await h.answer("좀만 더 자세히")).toBe(true);
			const progress = await h.port.writes.waitFor((w) => w.kind === "post" && w.msg.text.includes("↪ Q1. 방식"));
			expect(progress.msg.text).toContain("다음(Q2. 가드 추가)");
			expect(progress.msg.text).toContain("예/아니오로 답해 주세요");
			expect(await h.answer("빨리말해줘")).toBe(true);
			const warnPost = await h.port.writes.waitFor((w) => w.kind === "post" && w.msg.text.includes("⚠️ Q2. 가드 추가"));
			expect(warnPost.msg.text).toContain("예 또는 아니오로 답해 주세요");
			expect(warnPost.msg.text).toContain("기본값은 -");
			expect(await h.answer("취소")).toBe(true);
			await h.expectReply("fn1", { cancelled: true });
			expect((await h.finalEdit(shown.ts)).msg.text).toContain("🚫 취소됨");
		});
	});
});

describe("ask-auto-choice", () => {
	const ORIGIN = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: "700000000000000001" };
	const START = Date.parse("2026-11-20T03:00:00Z");
	const clock = { now: () => START };
	const HOUR = 3_600_000;

	/** Records card writes and lets a test await the one carrying buttons for a given ts (no polling). */
	class RecordingPort implements ChannelPort {
		readonly platform = "discord" as const;
		readonly buttons: Array<{ ts: string; buttons: readonly ActionButton[]; text: string }> = [];
		#waiters: Array<(entry: { ts: string; buttons: readonly ActionButton[]; text: string }) => void> = [];
		#next = 1;

		#note(ts: string, msg: OutboundMessage): void {
			if ((msg.buttons?.length ?? 0) === 0) return;
			const entry = { ts, buttons: msg.buttons ?? [], text: msg.text };
			this.buttons.push(entry);
			for (const waiter of this.#waiters.splice(0)) waiter(entry);
		}

		async post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
			const ts = String(900_000_000_000_000_000n + BigInt(this.#next++));
			this.#note(ts, msg);
			return { platform: "discord", conversationId: target.conversationId, messageId: ts };
		}
		async edit(ref: MessageRef, msg: OutboundMessage): Promise<void> {
			this.#note(ref.messageId, msg);
		}
		async react(): Promise<void> {}
		async uploadFile(): Promise<{ fileId: string }> {
			return { fileId: "F1" };
		}
		async permalink(): Promise<string | undefined> {
			return undefined;
		}
		mentionUser(userId: string): string {
			return `<@${userId}>`;
		}

		/** The next card version with buttons that arrives after `seen` of them. */
		nextButtons(seen: number): Promise<{ ts: string; buttons: readonly ActionButton[]; text: string }> {
			const found = this.buttons[seen];
			if (found !== undefined) return Promise.resolve(found);
			const { promise, resolve, reject } = Promise.withResolvers<{
				ts: string;
				buttons: readonly ActionButton[];
				text: string;
			}>();
			// sleep-ok: 카드가 안 올 때 실패시키는 제한 시간일 뿐, 도착은 이벤트로 기다린다
			const timer = setTimeout(() => reject(new Error("card did not arrive")), 2_000);
			this.#waiters.push((entry) => {
				clearTimeout(timer);
				resolve(entry);
			});
			return promise;
		}
	}

	const q = (id: string, question: string, labels: string[], extra: Partial<OmpAskQuestion> = {}): OmpAskQuestion => ({
		id,
		question,
		options: labels.map((label) => ({ label })),
		...extra,
	});

	let home: TestHome;
	let store: Store;
	let dbPath: string;
	let port: RecordingPort;
	let timers: ManualTimers;
	let broker: ApprovalBroker;

	beforeEach(() => {
		home = makeHome("jabbu-auto-choice-");
		dbPath = join(home.dir, "jabbu.db");
		store = openStore({ path: dbPath, clock, redact });
		port = new RecordingPort();
		timers = new ManualTimers();
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(port),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => undefined, clock, redact }),
			store,
			clock,
			timers,
		});
	});
	afterEach(() => {
		store.close();
		home.remove();
	});

	const ask = (questions: OmpAskQuestion[]): Promise<OmpDialogResponse> => {
		const request: OmpDialogRequest = { method: "ask", id: "a1", questions };
		return answerDialog(broker, ORIGIN, request, new AbortController().signal);
	};

	function recorded(): Array<{
		origin_key: string;
		thread_ref: string;
		question: string;
		chosen: string;
		created_at: number;
	}> {
		const db = new Database(dbPath, { readonly: true });
		try {
			return db
				.query("SELECT origin_key, thread_ref, question, chosen, created_at FROM auto_choices ORDER BY id")
				.all() as never;
		} finally {
			db.close();
		}
	}

	/** Runs one `ask` to its deadline; `click` is the option button the owner presses first (index into the card's buttons). */
	async function timeOut(questions: OmpAskQuestion[], click?: number): Promise<OmpDialogResponse> {
		const seen = port.buttons.length;
		const done = ask(questions);
		const card = await port.nextButtons(seen);
		if (click !== undefined) {
			expect(broker.handleAction({ actionId: card.buttons[click]?.actionId ?? "", userId: OWNER })).toBe(true);
		}
		timers.fireAll();
		return done;
	}

	describe("ask auto choices are recorded", () => {
		test("a timed-out ask files one row per unanswered question: the recommended option, else the first", async () => {
			const response = await timeOut([
				q("q1", "환경", ["dev", "prod"], { recommended: 1 }),
				q("q2", "알림", ["on", "off"]),
			]);
			expect(response).toEqual({ cancelled: true, timedOut: true });
			expect(recorded()).toEqual([
				{
					origin_key: ORIGIN.originKey,
					thread_ref: `${OWNER_DM}:${ORIGIN.threadTs}`,
					question: "환경",
					chosen: "prod",
					created_at: START,
				},
				{
					origin_key: ORIGIN.originKey,
					thread_ref: `${OWNER_DM}:${ORIGIN.threadTs}`,
					question: "알림",
					chosen: "on",
					created_at: START,
				},
			]);
		});

		test("a question the owner answered is not recorded; the one left to the deadline is", async () => {
			await timeOut([q("q1", "환경", ["dev", "prod"]), q("q2", "로그", ["short", "long"], { recommended: 1 })], 1);
			expect(recorded().map((row) => [row.question, row.chosen])).toEqual([["로그", "long"]]);
		});

		test("an ask the owner fully answered records nothing", async () => {
			const seen = port.buttons.length;
			const done = ask([q("q1", "환경", ["dev", "prod"])]);
			const card = await port.nextButtons(seen);
			expect(broker.handleAction({ actionId: card.buttons[0]?.actionId ?? "", userId: OWNER })).toBe(true);
			expect(await done).toEqual({ answers: [{ id: "q1", selectedOptions: ["dev"] }] });
			expect(recorded()).toEqual([]);
		});

		test("a select that times out records nothing", async () => {
			const seen = port.buttons.length;
			const done = answerDialog(
				broker,
				ORIGIN,
				{ method: "select", id: "s1", title: "배포 방식", options: ["blue-green", "canary"] },
				new AbortController().signal,
			);
			await port.nextButtons(seen);
			timers.fireAll();
			expect(await done).toEqual({ cancelled: true, timedOut: true });
			expect(recorded()).toEqual([]);
		});
	});

	describe("auto choices are shown", () => {
		test("the snapshot counts the last 24 hours and lists them for 7 days", async () => {
			await timeOut([
				q("q1", "환경 토큰 xoxb-TEST-0", ["dev", "prod"], { recommended: 1 }),
				q("q2", "알림", ["on", "off"]),
			]);
			const now = START + HOUR;
			const deps: SnapshotDeps = {
				homeDir: home.dir,
				repoDir: home.dir,
				timezone: "Asia/Seoul",
				config: { channels: { discord: { guildIds: ["400000000000000001"] } } } as never,
				now: () => now,
				callDaemon: async () => Promise.reject(new Error("no daemon")),
				run: async () => ({ code: 0, stdout: "", timedOut: false }),
				ompVersion: async () => "omp-stub 0.0.0",
			};
			const snapshot = await buildSnapshot(deps);
			if (!snapshot.autoChoices?.ok) throw new Error("autoChoices section missing");
			expect(snapshot.autoChoices.last24h).toBe(2);

			// Past 24 hours: still listed (7 days), no longer counted in `last24h`.
			const later = await buildSnapshot({ ...deps, now: () => START + 30 * HOUR });
			if (!later.autoChoices?.ok) throw new Error("autoChoices section missing");
			expect(later.autoChoices.items).toHaveLength(2);
			expect(later.autoChoices.last24h).toBe(0);
			// Past 7 days: gone from the list.
			const old = await buildSnapshot({ ...deps, now: () => START + 8 * 24 * HOUR });
			if (!old.autoChoices?.ok) throw new Error("autoChoices section missing");
			expect(old.autoChoices.items).toEqual([]);
		});
	});
});

// T-20261124-14: the broker tells the daemon when the owner's answer closed a card, and
// never for a timeout, a cancel or an abort. The adapter side (`resumeTyping`) is in discord-adapter.test.ts.
describe("ask-click-typing", () => {
	const THREAD = "9001";
	const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: THREAD };

	let dir: string;
	let store: Store;
	let transport: CardTransport;
	let timers: ManualTimers;
	let answered: Array<{ originKey: string; threadRef: string }>;
	let broker: ApprovalBroker;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ask-click-typing-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		transport = new CardTransport();
		timers = new ManualTimers();
		answered = [];
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => 1_000 },
			timers,
			onOwnerAnswered: (info) => answered.push(info),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const expected = [{ originKey: origin.originKey, threadRef: `${OWNER_DM}:${THREAD}` }];

	describe("owner answer notice", () => {
		test("AC-1: a choice card answered by a button reports the thread once", async () => {
			const handle = await broker.choose(origin, { text: "❓ 어느 쪽?", buttons: ["A", "B"], fallback: "A" });
			const ts = await transport.shown.promise;
			broker.handleAction({ actionId: `${CHOICE_ACTION_PREFIX}:0:${OWNER_DM}:${ts}`, userId: OWNER });
			expect(await handle.next()).toEqual({ kind: "choice", index: 0 });
			expect(answered).toEqual([]);
			await handle.close("A로 처리", "A");
			expect(answered).toEqual(expected);
		});

		test("AC-2: an approval card closed by approve or deny reports the thread", async () => {
			for (const decision of ["approve", "deny"] as const) {
				answered.length = 0;
				transport.shown = Promise.withResolvers<string>();
				const done = broker.ask(OWNER_DM, `작업 ${decision}`, { origin });
				const ts = await transport.shown.promise;
				broker.handleAction({ actionId: approvalActionId(decision, OWNER_DM, ts), userId: OWNER });
				expect(await done).toBe(decision === "approve" ? "approved" : "denied");
				expect(answered).toEqual(expected);
			}
		});

		test("AC-2: an approval card without a thread reports nothing", async () => {
			const done = broker.ask(OWNER_DM, "스레드 없음", { origin: { originKey: origin.originKey, channel: OWNER_DM } });
			const ts = await transport.shown.promise;
			broker.handleAction({ actionId: approvalActionId("approve", OWNER_DM, ts), userId: OWNER });
			await done;
			expect(answered).toEqual([]);
		});

		test("AC-3: a timed-out approval card reports nothing", async () => {
			const done = broker.ask(OWNER_DM, "시간초과", { origin });
			await transport.shown.promise;
			timers.fireAll();
			expect(await done).toBe("timeout");
			expect(answered).toEqual([]);
		});

		test("AC-3: an aborted approval card reports nothing", async () => {
			const controller = new AbortController();
			const done = broker.ask(OWNER_DM, "취소", { origin, signal: controller.signal });
			await transport.shown.promise;
			controller.abort();
			await done;
			expect(answered).toEqual([]);
		});

		test("AC-3: a choice card closed after a timeout or a cancel reports nothing, even with a partial answer", async () => {
			const handle = await broker.choose(origin, { text: "❓ 시간초과", buttons: ["A"], fallback: "A" });
			await transport.shown.promise;
			timers.fireAll();
			expect(await handle.next()).toMatchObject({ kind: "timeout" });
			await handle.close("시간초과", "부분 응답");
			expect(answered).toEqual([]);

			const controller = new AbortController();
			const second = await broker.choose(
				origin,
				{ text: "❓ 취소", buttons: ["A"], fallback: "A" },
				{ signal: controller.signal },
			);
			controller.abort();
			expect(await second.next()).toMatchObject({ kind: "cancelled" });
			await second.close("취소됨", undefined);
			expect(answered).toEqual([]);
		});
	});
});

describe("secret-modal-wired", () => {
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const BOT = "500000000000000000";
	const APP = "600000000000000000";
	const SECRET = "fake-secret-value-0123456789-abcdef";
	const origin = { originKey: `discord/guild/${CH}`, channel: CH, threadTs: undefined };
	const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => false, defer: () => {} };
	const core: CoreSink = { onInbound: () => undefined, onCommand: () => undefined, onAction: () => {} };

	type EditCall = Extract<FakeDiscordCall, { method: "editMessage" }>;
	type RespondCall = Extract<FakeDiscordCall, { method: "respondInteraction" }>;

	/** The first `custom_id` found anywhere in a components payload. */
	function findCustomId(node: unknown): string | undefined {
		if (Array.isArray(node)) {
			for (const item of node) {
				const found = findCustomId(item);
				if (found !== undefined) return found;
			}
			return undefined;
		}
		if (typeof node !== "object" || node === null) return undefined;
		if ("custom_id" in node && typeof node.custom_id === "string") return node.custom_id;
		for (const value of Object.values(node)) {
			const found = findCustomId(value);
			if (found !== undefined) return found;
		}
		return undefined;
	}

	/** Resolves `posted` with the card id and its button's custom id once a card with a button goes out. */
	class ModalTransport extends FakeDiscordTransport {
		posted = Promise.withResolvers<{ id: string; customId: string }>();
		override async createMessage(args: Parameters<FakeDiscordTransport["createMessage"]>[0]): Promise<{ id: string }> {
			const created = await super.createMessage(args);
			const customId = findCustomId(args.components);
			if (customId !== undefined) this.posted.resolve({ id: created.id, customId });
			return created;
		}
	}

	/** A Discord channel that remembers the options each modal request carried. */
	class RecordingChannel extends DiscordChannel {
		readonly modalOptions: SecretModalOptions[] = [];
		override requestSecretModal(options: SecretModalOptions): SecretModalHandle | undefined {
			this.modalOptions.push(options);
			return super.requestSecretModal(options);
		}
	}

	let dir: string;
	let store: Store;
	let transport: ModalTransport;
	let channel: RecordingChannel;
	let adapter: DiscordAdapter;
	let timers: ManualTimers;
	let broker: ApprovalBroker;
	let seq: bigint;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-secret-modal-wired-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		transport = new ModalTransport({ botUserId: BOT, applicationId: APP });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		channel = new RecordingChannel(transport, { ownerUserId: OWNER });
		adapter = new DiscordAdapter({
			channel,
			core,
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => 1_000 },
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
		});
		await adapter.start();
		timers = new ManualTimers();
		broker = brokerOn(channel);
		seq = 0n;
	});

	afterEach(async () => {
		await adapter.stop();
		store.close();
		rmSync(dir, { recursive: true, force: true });
		clearSecretIndex();
	});

	function brokerOn(port: ChannelPort): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(port),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
			store,
			clock: { now: () => 1_000 },
			timers,
		});
	}

	const nextId = (): string => String(820_000_000_000_000_000n + ++seq);
	const click = (customId: string, userId = OWNER) => {
		const id = nextId();
		return transport.emitInteraction({
			id,
			application_id: APP,
			type: 3,
			token: `tok-${id}`,
			channel_id: CH,
			data: { custom_id: customId, component_type: 2 },
			member: { user: { id: userId } },
		});
	};
	const submit = (customId: string, value: string) => {
		const id = nextId();
		return transport.emitInteraction({
			id,
			application_id: APP,
			type: 5,
			token: `tok-${id}`,
			channel_id: CH,
			data: {
				custom_id: customId,
				components: [{ type: 1, components: [{ type: 4, custom_id: "secret_value", value }] }],
			},
			member: { user: { id: OWNER } },
		});
	};
	const responses = (): RespondCall[] =>
		transport.calls.filter((call): call is RespondCall => call.method === "respondInteraction");
	const edits = (messageId: string): EditCall[] =>
		transport.calls.filter((call): call is EditCall => call.method === "editMessage" && call.messageId === messageId);

	const secretRequest = { method: "input", id: "s1", title: "API 키", secret: true, timeout: 60_000 } as const;
	const ask = (signal: AbortSignal = new AbortController().signal) =>
		answerDialog(broker, origin, secretRequest, signal);
	const shownCard = () => within(transport.posted.promise, 2_000, "the secret card");

	test("AC-1: button card, owner click opens a modal, submit answers { value } and masks it afterwards", async () => {
		const done = ask();
		const card = await shownCard();
		await click(card.customId);
		expect(responses().map((call) => call.response.type)).toEqual([9]);
		await submit(card.customId, SECRET);
		expect(responses().map((call) => call.response.type)).toEqual([9, 4]);
		expect(await within(done, 2_000, "the secret answer")).toEqual({ value: SECRET });

		expect(redact(`leak ${SECRET}`)).not.toContain(SECRET);
		const final = edits(card.id);
		expect(final).toHaveLength(1);
		expect(final[0]?.components).toEqual([]);
		expect(JSON.stringify(transport.calls)).not.toContain(SECRET);
		expect(broker.openDialogs(origin.originKey)).toBe(0);
	});

	test("AC-1: ttl follows the dialog deadline and the broker's own timer; expiry answers timedOut and cuts the buttons", async () => {
		const done = ask();
		const card = await shownCard();
		const ttl = deadlineOf(secretRequest);
		expect(ttl).toBe(59_000);
		expect(channel.modalOptions.map((o) => o.ttlMs)).toEqual([ttl]);
		expect(timers.delays).toEqual([59_000]);
		timers.fireAll();
		expect(await within(done, 2_000, "the expiry answer")).toEqual({ cancelled: true, timedOut: true });
		const final = edits(card.id);
		expect(final).toHaveLength(1);
		expect(final[0]?.components).toEqual([]);
		expect(JSON.stringify(final[0])).toContain("시간 초과");
		// The modal is gone with the card: a late click gets the ephemeral expired answer, not a modal.
		await click(card.customId);
		expect(responses().map((call) => call.response.type)).toEqual([4]);
	});

	test("AC-1: a dialog without a timeout waits the default modal ttl", async () => {
		const done = answerDialog(
			broker,
			origin,
			{ method: "input", id: "s2", title: "API 키", secret: true },
			new AbortController().signal,
		);
		await shownCard();
		expect(channel.modalOptions.map((o) => o.ttlMs)).toEqual([undefined]);
		expect(timers.delays).toEqual([300_000]);
		timers.fireAll();
		expect(await within(done, 2_000, "the expiry answer")).toEqual({ cancelled: true, timedOut: true });
	});

	test("AC-1: an abort answers cancelled and removes the buttons", async () => {
		const controller = new AbortController();
		const done = ask(controller.signal);
		const card = await shownCard();
		controller.abort();
		expect(await within(done, 2_000, "the cancelled answer")).toEqual({ cancelled: true });
		const final = edits(card.id);
		expect(final).toHaveLength(1);
		expect(final[0]?.components).toEqual([]);
		expect(JSON.stringify(final[0])).toContain("취소됨");
	});

	test("AC-1: cancelForRestart cuts the card to the restart line and settles cancelled", async () => {
		const done = ask();
		const card = await shownCard();
		expect(await broker.cancelForRestart()).toBe(1);
		expect(await within(done, 2_000, "the cancelled answer")).toEqual({ cancelled: true });
		const final = edits(card.id);
		expect(final).toHaveLength(1);
		expect(final[0]?.components).toEqual([]);
		expect(JSON.stringify(final[0])).toContain(RESTART_CUT_CARD_TEXT);
		expect(broker.openDialogs(origin.originKey)).toBe(0);
	});

	test("AC-1: a plain reply while waiting is not the secret; only the modal submit is", async () => {
		const done = ask();
		const card = await shownCard();
		expect(broker.openDialogs(origin.originKey)).toBe(1);
		expect(await broker.answerDialog(origin.originKey, "not-the-secret-reply")).toBe(false);
		expect(broker.openDialogs(origin.originKey)).toBe(1);
		await click(card.customId);
		await submit(card.customId, SECRET);
		expect(await within(done, 2_000, "the secret answer")).toEqual({ value: SECRET });
	});

	test("AC-1: a channel whose modal is not wired keeps the fail-closed cancel", async () => {
		const bare = new DiscordChannel(transport, { ownerUserId: OWNER });
		expect(bare.requestSecretModal({ title: "t", label: "l" })).toBeUndefined();
		broker = brokerOn(bare);
		const answer = await within(ask(), 2_000, "the fail-closed answer");
		expect(answer).toEqual({ cancelled: true });
		expect(channel.modalOptions).toEqual([]);
	});
});
