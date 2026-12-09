// Discord buttons: `ActionButton`s go out as Action Rows of button components, with
// Discord's limits (5 per row, 80-char labels, 100-char custom ids), and `buttons: []` clears them.
import { beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { ActionButton } from "../src/channel/port";
import type { ButtonValueLedger } from "../src/discord/button-values";
import { DiscordChannel } from "../src/discord/channel";
import type { EditMessageArgs } from "../src/discord/transport";
import { approvalActionId, choiceActionId } from "../src/safety/approval";
import { taskMergeActionId, taskRecommendActionId } from "../src/tasks/notify";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const DM = "123456789012345678";

let transport: FakeDiscordTransport;
let port: DiscordChannel;

const calls = <M extends FakeDiscordCall["method"]>(method: M) =>
	transport.calls.filter((c): c is FakeDiscordCall & { method: M } => c.method === method);

const button = (n: number, style?: ActionButton["style"]): ActionButton => ({
	actionId: `jabbu:test:${n}`,
	label: `버튼 ${n}`,
	...(style === undefined ? {} : { style }),
});

/** An in-memory ledger standing in for the store's key-value table. */
const memoryLedger = (): ButtonValueLedger => {
	const values = new Map<string, string>();
	return {
		getCursor: (key) => values.get(key),
		setCursor: (key, value) => values.set(key, value),
		deleteCursor: (key) => values.delete(key),
		listCursorKeys: (prefix) => [...values.keys()].filter((key) => key.startsWith(prefix)),
	};
};

beforeEach(() => {
	transport = new FakeDiscordTransport();
	transport.setChannel({ id: DM, type: 1 });
	port = new DiscordChannel(transport, { ownerUserId: OWNER });
});

describe("buttons as components", () => {
	test("three buttons are one Action Row of three buttons: primary→1, danger→4, no style→2", async () => {
		await port.post(
			{ conversationId: DM },
			{ text: "고르세요", buttons: [button(1, "primary"), button(2, "danger"), button(3)] },
		);
		expect(calls("createMessage")[0]?.components).toEqual([
			{
				type: 1,
				components: [
					{ type: 2, style: 1, label: "버튼 1", custom_id: "jabbu:test:1" },
					{ type: 2, style: 4, label: "버튼 2", custom_id: "jabbu:test:2" },
					{ type: 2, style: 2, label: "버튼 3", custom_id: "jabbu:test:3" },
				],
			},
		]);
	});

	test("six buttons are two Action Rows, five and one", async () => {
		await port.post({ conversationId: DM }, { text: "많음", buttons: [1, 2, 3, 4, 5, 6].map((n) => button(n)) });
		const rows = calls("createMessage")[0]?.components as Array<{ type: number; components: unknown[] }>;
		expect(rows.map((row) => [row.type, row.components.length])).toEqual([
			[1, 5],
			[1, 1],
		]);
	});

	test("a label over 80 characters is cut to 80", async () => {
		await port.post(
			{ conversationId: DM },
			{ text: "긴 라벨", buttons: [{ actionId: "jabbu:test:long", label: "가".repeat(90) }] },
		);
		const rows = calls("createMessage")[0]?.components as Array<{ components: Array<{ label: string }> }>;
		expect(rows[0]?.components[0]?.label).toBe("가".repeat(80));
	});

	test("a custom_id over 100 characters fails before anything is posted", async () => {
		const tooLong = { actionId: `jabbu:${"x".repeat(100)}`, label: "넘침" };
		await expect(port.post({ conversationId: DM }, { text: "넘침", buttons: [tooLong] })).rejects.toThrow(/custom_id/);
		expect(calls("createMessage")).toHaveLength(0);
	});

	test("an edit with buttons: [] sends components: []; an edit with buttons sends the new rows", async () => {
		const ref = await port.post({ conversationId: DM }, { text: "카드", buttons: [button(1, "primary")] });
		await port.edit(ref, { text: "결정됨", buttons: [] });
		expect(calls("editMessage")[0]).toMatchObject({ channelId: DM, messageId: ref.messageId, components: [] });
		await port.edit(ref, { text: "다시", buttons: [button(2)] });
		expect(calls("editMessage")[1]?.components).toEqual([
			{ type: 1, components: [{ type: 2, style: 2, label: "버튼 2", custom_id: "jabbu:test:2" }] },
		]);
	});

	test("a card redrawn without buttons drops them, a plain text edit leaves components alone", async () => {
		const ref = await port.post({ conversationId: DM }, { text: "카드", title: "제목", buttons: [button(1)] });
		await port.edit(ref, { text: "카드", title: "제목", body: "결정됨" });
		await port.edit(ref, { text: "글만 수정" });
		const [card, plain] = calls("editMessage");
		expect(card?.components).toEqual([]);
		expect(plain !== undefined && "components" in plain).toBe(false);
	});

	test("the real approval, choice and TASK action ids with 19- and 20-digit ids fit in 100 characters", () => {
		for (const id of ["1234567890123456789", "12345678901234567890"]) {
			const ids = [
				approvalActionId("approve", id, id),
				approvalActionId("deny", id, id),
				approvalActionId("retry", id, id),
				choiceActionId(24, id, id),
				taskMergeActionId("T-20261110-08"),
				taskRecommendActionId("T-20261110-08"),
			];
			for (const actionId of ids) expect(actionId.length).toBeLessThanOrEqual(100);
		}
	});
});

describe("button values across an edit", () => {
	beforeEach(() => {
		port.useButtonValues(memoryLedger());
	});

	test("an edit stores its new button values before editMessage resolves", async () => {
		let seenWhileEditing: string | undefined;
		class ObservingTransport extends FakeDiscordTransport {
			override async editMessage(args: EditMessageArgs): Promise<void> {
				seenWhileEditing = port.buttonValue(args.messageId, "jabbu:test:2");
				await super.editMessage(args);
			}
		}
		transport = new ObservingTransport();
		transport.setChannel({ id: DM, type: 1 });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		port.useButtonValues(memoryLedger());
		const ref = await port.post({ conversationId: DM }, { text: "카드", buttons: [button(1)] });
		const redraw = { text: "결정", buttons: [{ ...button(2), value: "새 값" }] };
		await port.edit(ref, redraw);
		expect(seenWhileEditing).toBe("새 값");
		expect(calls("editMessage")).toHaveLength(1);
	});

	test("a definitive edit failure rejects and restores the previous values", async () => {
		const ref = await port.post(
			{ conversationId: DM },
			{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
		);
		const fail = new DiscordCallError("definitive", "discord_http_404:10003", 404);
		transport.failNext.editMessage = [fail];
		const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
		await expect(port.edit(ref, redo)).rejects.toThrow("discord_http_404");
		expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
		expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
	});

	test("an ambiguous edit failure rejects and keeps the new values", async () => {
		const ref = await port.post(
			{ conversationId: DM },
			{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
		);
		const cause = new Error("네트워크");
		const fail = new DiscordCallError("ambiguous", "edit lost", undefined, undefined, cause);
		transport.failNext.editMessage = [fail];
		const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
		await expect(port.edit(ref, redo)).rejects.toThrow("edit lost");
		expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBe("새 값");
		// The retiring value is held, not dropped: the edit may not have landed, so the old button may still be up.
		expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
	});

	test("r62 F7: a retiring button's value stays readable until the edit lands, then drops", async () => {
		let seenWhileEditing: string | undefined;
		class ObservingTransport extends FakeDiscordTransport {
			override async editMessage(args: EditMessageArgs): Promise<void> {
				seenWhileEditing = port.buttonValue(args.messageId, "jabbu:test:1");
				await super.editMessage(args);
			}
		}
		transport = new ObservingTransport();
		transport.setChannel({ id: DM, type: 1 });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		port.useButtonValues(memoryLedger());
		const ref = await port.post(
			{ conversationId: DM },
			{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
		);
		await port.edit(ref, { text: "다시", buttons: [{ ...button(2), value: "새 값" }] });
		expect(seenWhileEditing).toBe("이전 값");
		expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBeUndefined();
		expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBe("새 값");
	});

	test("r62 F5: a stale restore from an overlapped edit cannot clobber a newer edit's values", async () => {
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		class GatedTransport extends FakeDiscordTransport {
			#edits = 0;
			override async editMessage(args: EditMessageArgs): Promise<void> {
				this.#edits += 1;
				if (this.#edits === 1) {
					// The first edit waits until the test lets it through, then fails definitively.
					await gateA;
					throw new DiscordCallError("definitive", "discord_http_404:10003", 404);
				}
				await super.editMessage(args);
			}
		}
		transport = new GatedTransport();
		transport.setChannel({ id: DM, type: 1 });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		port.useButtonValues(memoryLedger());
		const ref = await port.post(
			{ conversationId: DM },
			{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "P0" }] },
		);
		const editA = port.edit(ref, { text: "A", buttons: [{ ...button(2), value: "VA" }] });
		// B stages while A is still in flight, then lands.
		await port.edit(ref, { text: "B", buttons: [{ ...button(3), value: "VB" }] });
		expect(port.buttonValue(ref.messageId, "jabbu:test:3")).toBe("VB");
		// A now fails definitively: its restore must not bring P0 back over VB.
		releaseA();
		await expect(editA).rejects.toThrow("discord_http_404");
		expect(port.buttonValue(ref.messageId, "jabbu:test:3")).toBe("VB");
		expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBeUndefined();
		expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
	});

	test("r62 F8: a 429 edit failure restores the previous values", async () => {
		const ref = await port.post(
			{ conversationId: DM },
			{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
		);
		transport.failNext.editMessage = [new DiscordRateLimitedError(1_000)];
		const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
		await expect(port.edit(ref, redo)).rejects.toBeInstanceOf(DiscordRateLimitedError);
		expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
		expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
	});
});
