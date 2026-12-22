import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelPort, MessageRef, OutboundMessage, PostTarget, SecretModalHandle } from "../src/channel/port";
import { OriginMailbox } from "../src/core/mailbox";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, approvalActionId, choiceActionId } from "../src/safety/approval";
import { buildHostTools } from "../src/safety/host-tools";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

class OwnershipPort implements ChannelPort {
	readonly platform = "discord" as const;
	readonly posts: Array<{ ts: string; msg: OutboundMessage }> = [];
	readonly edits: Array<{ ref: MessageRef; msg: OutboundMessage }> = [];
	readonly modalCancels: string[] = [];
	readonly #postWaiters = new Map<number, () => void>();
	readonly #editWaiters = new Map<string, () => void>();
	#seq = 1;

	async post(_target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
		const ts = String(810_000_000_000_000_000n + BigInt(this.#seq++));
		const index = this.posts.length;
		this.posts.push({ ts, msg });
		this.#postWaiters.get(index)?.();
		this.#postWaiters.delete(index);
		return { platform: "discord", conversationId: OWNER_DM, messageId: ts };
	}

	async edit(ref: MessageRef, msg: OutboundMessage): Promise<void> {
		this.edits.push({ ref, msg });
		if (msg.buttons !== undefined && msg.buttons.length > 0) {
			this.#editWaiters.get(ref.messageId)?.();
			this.#editWaiters.delete(ref.messageId);
		}
	}

	async react(): Promise<void> {}
	async uploadFile(): Promise<{ fileId: string }> {
		return { fileId: "f1" };
	}
	async permalink(): Promise<string | undefined> {
		return undefined;
	}
	mentionUser(userId: string): string {
		return `<@${userId}>`;
	}
	requestSecretModal(options: { title: string }): SecretModalHandle {
		const customId = `secret:${options.title}:${this.#seq}`;
		const settled = Promise.withResolvers<{ ok: false; reason: "cancelled" }>();
		return {
			customId,
			promise: settled.promise,
			cancel: () => {
				this.modalCancels.push(customId);
				settled.resolve({ ok: false, reason: "cancelled" });
			},
		};
	}

	async waitForPost(index: number): Promise<string> {
		if (this.posts[index] === undefined) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#postWaiters.set(index, resolve);
			await within(promise, 2_000, `post #${index}`);
		}
		const ts = this.posts[index]?.ts;
		if (ts === undefined) throw new Error(`post #${index} never arrived`);
		return ts;
	}

	async waitForButtons(ts: string): Promise<void> {
		if (this.edits.some((entry) => entry.ref.messageId === ts && (entry.msg.buttons?.length ?? 0) > 0)) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#editWaiters.set(ts, resolve);
		await within(promise, 2_000, `buttons on ${ts}`);
	}
}

describe("approval and dialog turn opRef ownership", () => {
	const ORIGIN_KEY = `discord/dm/${OWNER_DM}`;
	const THREAD = "9001";
	const clock = { now: () => 1_000 };

	let dir: string;
	let store: Store;
	let port: OwnershipPort;
	let timers: ManualTimers;
	let broker: ApprovalBroker;
	let logLines: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-opref-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
		port = new OwnershipPort();
		timers = new ManualTimers();
		logLines = [];
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(port),
			ownerUserId: OWNER,
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			store,
			clock,
			timers,
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("withdrawForTurn cancels op1 approval/choice/secret/heldInput and rejects late clicks and replies", async () => {
		const op1Origin = { originKey: ORIGIN_KEY, channel: OWNER_DM, threadTs: THREAD, opRef: "op-1" };
		const approvalPromise = broker.ask(OWNER_DM, "rm data", { origin: op1Origin });
		const approvalTs = await port.waitForPost(0);
		await port.waitForButtons(approvalTs);
		const choice = await broker.choose(op1Origin, { text: "❓ pick", buttons: ["A", "B"], fallback: "A" });
		const choiceTs = await port.waitForPost(1);
		const secretPosted = Promise.withResolvers<void>();
		const secretPromise = broker.requestSecret(
			op1Origin,
			{ title: "op1-key", label: "key" },
			{ trackDialog: true, onPosted: () => secretPosted.resolve() },
		);
		await within(secretPosted.promise, 2_000, "op1 secret posted");
		broker.holdInput(ORIGIN_KEY, "op-1", "held-for-op1");

		expect(broker.openDialogs(ORIGIN_KEY, "op-1")).toBe(2);
		expect(broker.withdrawForTurn(ORIGIN_KEY, "op-1", "owner_stop")).toBe(3);

		expect(await within(approvalPromise, 2_000, "op1 approval")).toBe("denied");
		expect(await within(choice.next(), 2_000, "op1 choice")).toEqual({ kind: "cancelled" });
		expect(await within(secretPromise, 2_000, "op1 secret")).toEqual({ ok: false, reason: "cancelled" });
		expect(port.modalCancels).toHaveLength(1);
		expect(store.getApproval(`${OWNER_DM}:${approvalTs}`)?.status).toBe("expired");
		expect(store.getApproval(`${OWNER_DM}:${choiceTs}`)?.status).toBe("expired");
		expect(broker.takeInput(ORIGIN_KEY, "op-1")).toBeUndefined();

		expect(broker.handleAction({ actionId: approvalActionId("approve", OWNER_DM, approvalTs), userId: OWNER })).toBe(
			false,
		);
		expect(broker.handleAction({ actionId: choiceActionId(0, OWNER_DM, choiceTs), userId: OWNER })).toBe(false);
		expect(broker.handleCardReply({ approvalId: `${OWNER_DM}:${approvalTs}`, ts: "reply-1", text: "승인" })).toEqual({
			kind: "route",
			originKey: ORIGIN_KEY,
		});
		expect(store.getApproval(`${OWNER_DM}:${approvalTs}`)?.status).toBe("expired");
	});

	test("opRef scoping isolates op2 and standalone !secret from op1", async () => {
		const op1 = { originKey: ORIGIN_KEY, channel: OWNER_DM, threadTs: THREAD, opRef: "op-1" };
		const op2 = { originKey: ORIGIN_KEY, channel: OWNER_DM, threadTs: THREAD, opRef: "op-2" };
		const standalone = { originKey: ORIGIN_KEY, channel: OWNER_DM, threadTs: THREAD };

		const op1Choice = await broker.choose(op1, { text: "❓ op1", buttons: ["1", "2"], fallback: "1" });
		const op2Choice = await broker.choose(op2, { text: "❓ op2", buttons: ["1", "2"], fallback: "1" });
		const op2Approval = broker.ask(OWNER_DM, "op2 approval", { origin: op2 });
		const op2ApprovalTs = await port.waitForPost(2);
		await port.waitForButtons(op2ApprovalTs);
		const standalonePosted = Promise.withResolvers<void>();
		const standaloneSecret = broker.requestSecret(
			standalone,
			{ title: "standalone", label: "key" },
			{ trackDialog: false, onPosted: () => standalonePosted.resolve() },
		);
		await within(standalonePosted.promise, 2_000, "standalone secret posted");
		broker.holdInput(ORIGIN_KEY, "op-2", "keep-op2-input");

		expect(broker.openDialogs(ORIGIN_KEY, "op-2")).toBe(1);
		expect(broker.openDialogs(ORIGIN_KEY, "op-1")).toBe(1);
		const op2Next = op2Choice.next();
		expect(await broker.answerDialog(ORIGIN_KEY, "2", "op-2")).toBe(true);
		expect(await within(op2Next, 2_000, "op2 choice answer")).toEqual({ kind: "text", text: "2" });

		broker.dropInput(ORIGIN_KEY, "turn_ended", "op-1");
		expect(broker.takeInput(ORIGIN_KEY, "op-2")).toBe("keep-op2-input");

		expect(broker.withdrawForTurn(ORIGIN_KEY, "op-1", "aborted")).toBe(1);
		expect(await within(op1Choice.next(), 2_000, "op1 cancelled")).toEqual({ kind: "cancelled" });
		expect(port.modalCancels).toEqual([]);
		expect(broker.handleAction({ actionId: approvalActionId("approve", OWNER_DM, op2ApprovalTs), userId: OWNER })).toBe(
			true,
		);
		expect(await within(op2Approval, 2_000, "op2 approval")).toBe("approved");

		broker.withdrawForTurn(ORIGIN_KEY, "op-2", "done");
		expect(port.modalCancels).toEqual([]);
		await broker.cancelForRestart();
		expect(await within(standaloneSecret, 2_000, "standalone secret")).toEqual({ ok: false, reason: "cancelled" });
	});

	test("buildHostTools attaches live turnOpRef to approval and dispatch approval origins", async () => {
		let currentOp: string | undefined = "op-tool-1";
		let dispatchOriginOp: string | undefined;
		const tools = buildHostTools({
			originKey: ORIGIN_KEY,
			channels: registryOf(port),
			broker,
			log: createLogger({ sink: () => undefined, clock, redact }),
			homeDir: dir,
			workspaceDir: dir,
			channel: OWNER_DM,
			threadTs: () => THREAD,
			turnOpRef: () => currentOp,
			dispatchTool: (approve) => ({
				name: "jabbu_dispatch",
				label: "dispatch",
				description: "dispatch",
				parameters: { type: "object", properties: {} },
				execute: async () => {
					const wait = approve("high risk", {}, new AbortController().signal);
					const ts = await port.waitForPost(0);
					await port.waitForButtons(ts);
					dispatchOriginOp = broker.pendingRequests().find((r) => r.approvalId === `${OWNER_DM}:${ts}`)?.originKey;
					expect(broker.withdrawForTurn(ORIGIN_KEY, "op-tool-1", "test")).toBe(1);
					const res = await wait;
					return typeof res === "string" ? res : res.replied;
				},
			}),
		});
		const dispatchTool = tools.find((tool) => tool.name === "jabbu_dispatch");
		expect(dispatchTool).toBeDefined();
		expect(await dispatchTool?.execute({}, { signal: new AbortController().signal })).toBe("denied");
		expect(dispatchOriginOp).toBe(ORIGIN_KEY);

		const approvalTool = tools.find((tool) => tool.name === "jabbu_request_approval");
		expect(approvalTool).toBeDefined();
		currentOp = "op-tool-2";
		const askWait = approvalTool?.execute({ summary: "push" }, { signal: new AbortController().signal });
		const ts2 = await port.waitForPost(1);
		await port.waitForButtons(ts2);
		expect(broker.withdrawForTurn(ORIGIN_KEY, "op-tool-2", "aborted")).toBe(1);
		expect(await askWait).toBe("denied");
	});

	describe("OriginMailbox withdraws turn approvals on every termination path", () => {
		const sessionStore = new FakeSessionStore();
		const makeMailbox = (
			withdrawn: Array<{ opRef: string; reason: string }>,
			onWithdraw: (opRef: string) => void,
			hold = true,
		) => {
			let driver: FakeOmpDriver | undefined;
			const mailbox = new OriginMailbox({
				originKey: ORIGIN_KEY,
				store,
				clock,
				timezone: "Asia/Seoul",
				statusProvider: async () => "ok",
				log: createLogger({ sink: () => undefined, clock, redact }),
				sessionDirFor: () => join(dir, "sessions"),
				driverFactory: (_origin, sessionDir) => {
					driver = new FakeOmpDriver({ sessionDir, store: sessionStore, holdTurns: hold });
					return driver;
				},
				dialogs: {
					open: () => 0,
					answer: async () => false,
					withdraw: (_origin, opRef, reason) => {
						withdrawn.push({ opRef, reason });
						onWithdraw(opRef);
						return 0;
					},
					ambiguous: () => undefined,
				},
			});
			return { mailbox, getDriver: () => driver };
		};

		test("onFinal, !stop, /new, pauseTurn and onExit all call withdraw with the turn opRef", async () => {
			const cases = ["final", "stop", "new", "pause", "exit"] as const;
			let msgSeq = 1;
			for (const kind of cases) {
				const withdrawn: Array<{ opRef: string; reason: string }> = [];
				let expectedOp: string | undefined;
				const seen = Promise.withResolvers<void>();
				const { mailbox, getDriver } = makeMailbox(
					withdrawn,
					(opRef) => {
						if (expectedOp === undefined || opRef === expectedOp) seen.resolve();
					},
					true,
				);
				const id = `${OWNER_DM}:${750_000_000_000_000_000n + BigInt(msgSeq++)}`;
				await mailbox.enqueue({
					platformMessageId: id,
					originKey: ORIGIN_KEY,
					ownerVerified: true,
					text: `work ${kind}`,
					threadRef: `${OWNER_DM}:${THREAD}`,
				});
				const opRef = mailbox.turnOpRef;
				if (opRef === undefined) throw new Error(`turn never started for ${kind}`);
				expectedOp = opRef;
				const driver = getDriver();
				if (driver === undefined) throw new Error("no driver");

				if (kind === "final") {
					driver.release();
					await mailbox.whenTurnEnds();
				} else if (kind === "stop") {
					const stopId = `${OWNER_DM}:${750_000_000_000_000_000n + BigInt(msgSeq++)}`;
					await mailbox.enqueue({
						platformMessageId: stopId,
						originKey: ORIGIN_KEY,
						ownerVerified: true,
						text: "!stop",
						threadRef: `${OWNER_DM}:${THREAD}`,
					});
				} else if (kind === "new") {
					const newId = `${OWNER_DM}:${750_000_000_000_000_000n + BigInt(msgSeq++)}`;
					await mailbox.enqueue({
						platformMessageId: newId,
						originKey: ORIGIN_KEY,
						ownerVerified: true,
						text: "!new",
						threadRef: `${OWNER_DM}:${THREAD}`,
					});
				} else if (kind === "pause") {
					await mailbox.pauseTurn();
				} else {
					driver.crash(137);
					await mailbox.whenTurnEnds();
				}

				await within(seen.promise, 2_000, `withdraw for ${kind}`);
				expect(withdrawn.some((entry) => entry.opRef === opRef)).toBe(true);
				await mailbox.close();
			}
		});
	});
});
