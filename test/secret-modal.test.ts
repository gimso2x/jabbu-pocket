import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChannelPort } from "../src/channel/port";
import { DENIED_TEXT } from "../src/channel/text";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import {
	buildSecretModalResponse,
	extractSecretModalValue,
	isSecretModalCustomId,
	SECRET_MODAL_FIELD_ID,
	SECRET_MODAL_PREFIX,
	type SecretModalHandle,
	type SecretModalOptions,
} from "../src/discord/secret-modal";
import type { DiscordInteraction } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { clearSecretIndex, indexSecretValue, redact } from "../src/redact";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const STRANGER = "100000000000000002";
const BOT = "500000000000000000";
const APP = "600000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const NOW = 1_800_000_000_000;
const EXPIRED_TEXT = "만료되었거나 이미 처리된 요청입니다.";
const INVALID_TEXT = "입력 형식이 올바르지 않습니다. 다시 시도해 주세요.";
const ACK_TEXT = "✅ 입력을 안전하게 전달했습니다.";

type RespondCall = Extract<FakeDiscordCall, { method: "respondInteraction" }>;
type ModalData = {
	custom_id?: string;
	title?: string;
	components?: Array<{ type?: number; components?: Array<Record<string, unknown>> }>;
};

describe("secret-modal", () => {
	let transport: FakeDiscordTransport;
	let adapter: DiscordAdapter;
	let channel: DiscordChannel;
	let logs: string[];
	let handles: SecretModalHandle[];
	let stoppedAdapter: DiscordAdapter | null;
	let seq: bigint;

	const noDeliveries: DeliverySource = {
		claimDue: () => [],
		confirm: () => {},
		fail: () => false,
		defer: () => {},
	};

	const core: CoreSink = {
		onInbound: () => undefined,
		onCommand: () => undefined,
		onAction: () => {},
	};

	beforeEach(async () => {
		transport = new FakeDiscordTransport({ botUserId: BOT, applicationId: APP });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		logs = [];
		handles = [];
		stoppedAdapter = null;
		seq = 0n;
		channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		adapter = new DiscordAdapter({
			channel,
			core,
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => NOW },
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		});
		await adapter.start();
	});

	afterEach(async () => {
		clearSecretIndex();
		for (const handle of handles) handle.cancel();
		if (adapter !== stoppedAdapter) await adapter.stop();
	});

	function nextId(): string {
		seq += 1n;
		return String(810_000_000_000_000_000n + seq);
	}

	function register(options: Partial<SecretModalOptions> = {}): SecretModalHandle {
		const handle = adapter.requestSecretModal({ title: "Secret", label: "Value", ...options });
		handles.push(handle);
		return handle;
	}

	function buttonInteraction(customId: string, userId = OWNER, id = nextId(), guildId?: string): DiscordInteraction {
		return {
			id,
			application_id: APP,
			type: 3,
			token: `tok-${id}`,
			channel_id: CH,
			...(guildId === undefined ? {} : { guild_id: guildId }),
			data: { custom_id: customId, component_type: 2 },
			member: { user: { id: userId } },
		};
	}

	function submitInteraction(
		customId: string,
		value: string,
		userId = OWNER,
		id = nextId(),
		guildId?: string,
	): DiscordInteraction {
		return {
			id,
			application_id: APP,
			type: 5,
			token: `tok-${id}`,
			channel_id: CH,
			...(guildId === undefined ? {} : { guild_id: guildId }),
			data: {
				custom_id: customId,
				components: [{ type: 1, components: [{ type: 4, custom_id: SECRET_MODAL_FIELD_ID, value }] }],
			},
			member: { user: { id: userId } },
		};
	}

	const respondCalls = (): RespondCall[] =>
		transport.calls.filter((call): call is RespondCall => call.method === "respondInteraction");
	const responsesFor = (interactionId: string): RespondCall[] =>
		respondCalls().filter((call) => call.interactionId === interactionId);

	function ephemeralText(call: RespondCall | undefined): string {
		expect(call).toBeDefined();
		if (call === undefined) return "";
		expect(call.response.type).toBe(4);
		expect(call.response.data?.flags).toBe(64);
		return String(call.response.data?.content ?? "");
	}

	test("non-owner button and modal submit are denied ephemerally and leave the request pending", async () => {
		const handle = register();
		let resolutions = 0;
		handle.promise.then(() => {
			resolutions += 1;
		});
		const deniedButton = buttonInteraction(handle.customId, STRANGER);
		await transport.emitInteraction(deniedButton);
		const buttonResponses = responsesFor(deniedButton.id);
		expect(buttonResponses).toHaveLength(1);
		expect(ephemeralText(buttonResponses[0])).toContain(DENIED_TEXT);
		expect(respondCalls().some((call) => call.response.type === 9)).toBe(false);

		const ownerButton = buttonInteraction(handle.customId, OWNER);
		await transport.emitInteraction(ownerButton);
		expect(responsesFor(ownerButton.id).map((call) => call.response.type)).toEqual([9]);

		const deniedSubmit = submitInteraction(handle.customId, "stranger-value", STRANGER);
		await transport.emitInteraction(deniedSubmit);
		const submitResponses = responsesFor(deniedSubmit.id);
		expect(submitResponses).toHaveLength(1);
		expect(ephemeralText(submitResponses[0])).toContain(DENIED_TEXT);
		await Promise.resolve();
		expect(resolutions).toBe(0);

		const ownerSubmit = submitInteraction(handle.customId, "owner-secret", OWNER);
		await transport.emitInteraction(ownerSubmit);
		expect(await handle.promise).toEqual({ ok: true, value: "owner-secret" });
		await Promise.resolve();
		expect(resolutions).toBe(1);
	});

	test("owner button opens a type 9 modal with the requested fields and no deferred update", async () => {
		const title = "Paste the token";
		const label = "Token value";
		const placeholder = "hidden input";
		const handle = register({ title, label, placeholder, minLength: 8, maxLength: 64 });
		const click = buttonInteraction(handle.customId, OWNER);
		await transport.emitInteraction(click);
		const responses = responsesFor(click.id);
		expect(responses).toHaveLength(1);
		const first = responses[0];
		expect(first?.response.type).toBe(9);
		expect(respondCalls().some((call) => call.response.type === 6)).toBe(false);
		const data = (first?.response.data ?? {}) as ModalData;
		expect(data.custom_id).toBe(handle.customId);
		expect(data.title).toBe(title);
		expect(data.components).toHaveLength(1);
		expect(data.components?.[0]?.type).toBe(1);
		expect(data.components?.[0]?.components).toHaveLength(1);
		expect(data.components?.[0]?.components?.[0]).toMatchObject({
			type: 4,
			custom_id: "secret_value",
			label,
			placeholder,
			style: 1,
			required: true,
			min_length: 8,
			max_length: 64,
		});
		expect(SECRET_MODAL_FIELD_ID).toBe("secret_value");
		handle.cancel();
		expect(await handle.promise).toEqual({ ok: false, reason: "cancelled" });
	});

	test("registration rejects options past Discord modal limits", () => {
		const base = { title: "Secret", label: "Value" };
		expect(() => adapter.requestSecretModal({ ...base, title: "t".repeat(46) })).toThrow();
		expect(() => adapter.requestSecretModal({ ...base, label: "l".repeat(46) })).toThrow();
		expect(() => adapter.requestSecretModal({ ...base, placeholder: "p".repeat(101) })).toThrow();
		expect(() => adapter.requestSecretModal({ ...base, minLength: 0 })).toThrow();
		expect(() => adapter.requestSecretModal({ ...base, maxLength: 4001 })).toThrow();
	});

	test("invalid owner submits get an ephemeral error and do not consume the request", async () => {
		const handle = register({ minLength: 4, maxLength: 10 });
		let resolutions = 0;
		handle.promise.then(() => {
			resolutions += 1;
		});
		for (const bad of ["", "   ", "abc", "x".repeat(11)]) {
			const submit = submitInteraction(handle.customId, bad, OWNER);
			await transport.emitInteraction(submit);
			const responses = responsesFor(submit.id);
			expect(responses).toHaveLength(1);
			expect(ephemeralText(responses[0])).toContain(INVALID_TEXT);
			await Promise.resolve();
			expect(resolutions).toBe(0);
		}
		const valid = submitInteraction(handle.customId, "abcd1234", OWNER);
		await transport.emitInteraction(valid);
		expect(await handle.promise).toEqual({ ok: true, value: "abcd1234" });
		await Promise.resolve();
		expect(resolutions).toBe(1);
	});

	test("valid submit resolves once, ACKs ephemerally and leaves no value or customId in messages or logs", async () => {
		const handle = register({ minLength: 3, maxLength: 40 });
		const secret = "hunter2-modal-value";
		const submit = submitInteraction(handle.customId, secret, OWNER);
		await transport.emitInteraction(submit);
		const responses = responsesFor(submit.id);
		expect(responses).toHaveLength(1);
		expect(ephemeralText(responses[0])).toBe(ACK_TEXT);
		expect(await handle.promise).toEqual({ ok: true, value: secret });

		const customIdToken = handle.customId.slice(SECRET_MODAL_PREFIX.length);
		const serializedResponse = JSON.stringify(responses[0]);
		expect(serializedResponse).not.toContain(secret);
		expect(serializedResponse).not.toContain(handle.customId);
		expect(serializedResponse).not.toContain(customIdToken);

		const messageCalls = transport.calls.filter(
			(call) =>
				call.method === "createMessage" || call.method === "editMessage" || call.method === "followupInteraction",
		);
		expect(messageCalls).toEqual([]);
		expect(transport.count("createMessage")).toBe(0);

		for (const line of logs) {
			expect(line).not.toContain(secret);
			expect(line).not.toContain(handle.customId);
			expect(line).not.toContain(customIdToken);
			expect(line).not.toContain(submit.token);
		}
	});

	test("duplicate interaction ids are ignored for both button clicks and modal submits", async () => {
		const handle = register();
		let resolutions = 0;
		handle.promise.then(() => {
			resolutions += 1;
		});
		const click = buttonInteraction(handle.customId, OWNER);
		await transport.emitInteraction(click);
		await transport.emitInteraction(click);
		expect(responsesFor(click.id).map((call) => call.response.type)).toEqual([9]);

		const submit = submitInteraction(handle.customId, "duplicate-secret", OWNER);
		await transport.emitInteraction(submit);
		await transport.emitInteraction(submit);
		expect(responsesFor(submit.id)).toHaveLength(1);
		expect(await handle.promise).toEqual({ ok: true, value: "duplicate-secret" });
		await Promise.resolve();
		expect(resolutions).toBe(1);
	});

	test("a re-submit after consumption with a new interaction id gets the expired response", async () => {
		const handle = register();
		let resolutions = 0;
		handle.promise.then(() => {
			resolutions += 1;
		});
		const first = submitInteraction(handle.customId, "first-secret", OWNER);
		await transport.emitInteraction(first);
		expect(await handle.promise).toEqual({ ok: true, value: "first-secret" });
		const again = submitInteraction(handle.customId, "second-secret", OWNER);
		await transport.emitInteraction(again);
		const responses = responsesFor(again.id);
		expect(responses).toHaveLength(1);
		expect(ephemeralText(responses[0])).toContain(EXPIRED_TEXT);
		await Promise.resolve();
		expect(resolutions).toBe(1);
	});

	test("cancel resolves cancelled and later button clicks get the expired response", async () => {
		const handle = register();
		handle.cancel();
		expect(await handle.promise).toEqual({ ok: false, reason: "cancelled" });
		const click = buttonInteraction(handle.customId, OWNER);
		await transport.emitInteraction(click);
		const responses = responsesFor(click.id);
		expect(responses).toHaveLength(1);
		expect(ephemeralText(responses[0])).toContain(EXPIRED_TEXT);
	});

	test("TTL expiry resolves expired and later button clicks get the expired response", async () => {
		const handle = register({ ttlMs: 5 });
		expect(await handle.promise).toEqual({ ok: false, reason: "expired" });
		const click = buttonInteraction(handle.customId, OWNER);
		await transport.emitInteraction(click);
		const responses = responsesFor(click.id);
		expect(responses).toHaveLength(1);
		expect(ephemeralText(responses[0])).toContain(EXPIRED_TEXT);
	});

	test("stop disposes pending requests", async () => {
		const handle = register();
		stoppedAdapter = adapter;
		await adapter.stop();
		expect(await handle.promise).toEqual({ ok: false, reason: "disposed" });
	});

	test("servers outside live guildIds are denied ephemerally without opening or consuming the modal", async () => {
		const OTHER_GUILD = "300000000000000002";
		const handle = register();
		let resolutions = 0;
		handle.promise.then(() => {
			resolutions += 1;
		});
		adapter.setChannelPolicy({ guildIds: [GUILD] });

		const deniedButton = buttonInteraction(handle.customId, OWNER, nextId(), OTHER_GUILD);
		await transport.emitInteraction(deniedButton);
		expect(ephemeralText(responsesFor(deniedButton.id)[0])).toBe("이 서버에서는 비밀 입력을 받지 않습니다");
		expect(respondCalls().some((call) => call.response.type === 9)).toBe(false);

		const deniedSubmit = submitInteraction(handle.customId, "blocked-secret", OWNER, nextId(), OTHER_GUILD);
		await transport.emitInteraction(deniedSubmit);
		expect(ephemeralText(responsesFor(deniedSubmit.id)[0])).toBe("이 서버에서는 비밀 입력을 받지 않습니다");
		expect(logs.filter((line) => line.includes("event=secret_modal_guild_denied"))).toHaveLength(2);
		await Promise.resolve();
		expect(resolutions).toBe(0);

		adapter.setChannelPolicy({ guildIds: [OTHER_GUILD] });
		const revokedSubmit = submitInteraction(handle.customId, "revoked-secret", OWNER, nextId(), GUILD);
		await transport.emitInteraction(revokedSubmit);
		expect(ephemeralText(responsesFor(revokedSubmit.id)[0])).toBe("이 서버에서는 비밀 입력을 받지 않습니다");
		await Promise.resolve();
		expect(resolutions).toBe(0);

		const allowedSubmit = submitInteraction(handle.customId, "allowed-secret", OWNER, nextId(), OTHER_GUILD);
		await transport.emitInteraction(allowedSubmit);
		expect(ephemeralText(responsesFor(allowedSubmit.id)[0])).toBe(ACK_TEXT);
		expect(await handle.promise).toEqual({ ok: true, value: "allowed-secret" });
		expect(resolutions).toBe(1);
	});

	test("DM secret modal submit stays allowed when guildIds is set", async () => {
		const handle = register();
		adapter.setChannelPolicy({ guildIds: [GUILD] });
		const dmSubmit = submitInteraction(handle.customId, "dm-secret", OWNER, nextId(), undefined);
		await transport.emitInteraction(dmSubmit);
		expect(ephemeralText(responsesFor(dmSubmit.id)[0])).toBe(ACK_TEXT);
		expect(await handle.promise).toEqual({ ok: true, value: "dm-secret" });
	});

	test("helper checks: custom id detection, value extraction and modal response limits", async () => {
		const handle = register();
		expect(isSecretModalCustomId(handle.customId)).toBe(true);
		expect(isSecretModalCustomId(`${SECRET_MODAL_PREFIX}another-id`)).toBe(true);
		expect(isSecretModalCustomId("approve:1")).toBe(false);
		expect(isSecretModalCustomId("")).toBe(false);
		expect(isSecretModalCustomId(undefined)).toBe(false);
		expect(isSecretModalCustomId(null)).toBe(false);
		expect(isSecretModalCustomId(42)).toBe(false);
		expect(isSecretModalCustomId({})).toBe(false);
		handle.cancel();
		await handle.promise;

		const nested = [{ type: 1, components: [{ type: 4, custom_id: "secret_value", value: "abc" }] }];
		expect(extractSecretModalValue(nested)).toBe("abc");
		const otherField = [{ type: 1, components: [{ custom_id: "other", value: "x" }] }];
		expect(extractSecretModalValue(otherField)).toBeUndefined();
		const nonString = [{ type: 1, components: [{ custom_id: "secret_value", value: 42 }] }];
		expect(extractSecretModalValue(nonString)).toBeUndefined();
		const whitespace = [{ type: 1, components: [{ custom_id: "secret_value", value: "   " }] }];
		expect(extractSecretModalValue(whitespace)).toBe("   ");
		expect(extractSecretModalValue(undefined)).toBeUndefined();
		expect(extractSecretModalValue([null, "text", { components: "bad" }])).toBeUndefined();
		const nullValue = [{ components: [{ custom_id: "secret_value", value: null }] }];
		expect(extractSecretModalValue(nullValue)).toBeUndefined();

		const customId = `${SECRET_MODAL_PREFIX}helper-check`;
		const title = "T".repeat(45);
		const label = "L".repeat(45);
		const placeholder = "P".repeat(100);
		const built = buildSecretModalResponse({ title, label, placeholder, minLength: 1, maxLength: 4000 }, customId);
		expect(built.type).toBe(9);
		const data = (built.data ?? {}) as ModalData;
		expect(data.custom_id).toBe(customId);
		expect(data.title).toBe(title);
		const inner = data.components?.[0]?.components?.[0];
		expect(inner).toMatchObject({
			type: 4,
			custom_id: "secret_value",
			label,
			placeholder,
			style: 1,
			required: true,
			min_length: 1,
			max_length: 4000,
		});
	});
	describe("redacting port wrapper", () => {
		const SECRET = "fake-secret-value-0123456789-abcdef";
		const wrapped = (port: ChannelPort): ChannelPort => registryOf(port).get("discord");

		/** Options the wrapped adapter received, with a handle the test cancels. */
		function capturing(): { port: ChannelPort; seen: SecretModalOptions[] } {
			const seen: SecretModalOptions[] = [];
			const port: ChannelPort = {
				platform: "discord",
				post: async (target) => ({ platform: "discord", conversationId: target.conversationId, messageId: "1" }),
				edit: async () => {},
				react: async () => {},
				uploadFile: async () => ({ fileId: "F1" }),
				permalink: async () => undefined,
				mentionUser: (userId) => `<@${userId}>`,
				requestSecretModal: (options) => {
					seen.push(options);
					return adapter.requestSecretModal(options);
				},
			};
			return { port, seen };
		}

		test("title and label are cut to 45 codepoints after redaction, the placeholder to 100", () => {
			indexSecretValue(SECRET);
			const { port, seen } = capturing();
			const longTitle = `${"t".repeat(40)} ${SECRET}`;
			// Redaction swaps the secret for a longer marker: cutting before it would overflow Discord's limit.
			expect(redact(longTitle).length).toBeGreaterThan(45);
			const handle = wrapped(port).requestSecretModal?.({
				title: longTitle,
				label: `${"😀".repeat(30)}${SECRET}`,
				placeholder: `${"p".repeat(95)}${SECRET}`,
			});
			expect(handle).toBeDefined();
			if (handle !== undefined) handles.push(handle);
			expect(seen).toHaveLength(1);
			const [options] = seen;
			expect([...(options?.title ?? "")].length).toBeLessThanOrEqual(45);
			expect([...(options?.label ?? "")].length).toBeLessThanOrEqual(45);
			expect([...(options?.placeholder ?? "")].length).toBeLessThanOrEqual(100);
			expect(options?.label.isWellFormed()).toBe(true);
			for (const field of [options?.title, options?.label, options?.placeholder])
				expect(field ?? "").not.toContain(SECRET);
		});

		test("the submitted value reaches the caller raw even while it is indexed for masking", async () => {
			indexSecretValue(SECRET);
			const { port } = capturing();
			const handle = wrapped(port).requestSecretModal?.({ title: "Secret", label: "Value" });
			expect(handle).toBeDefined();
			if (handle === undefined) return;
			handles.push(handle);
			await transport.emitInteraction(submitInteraction(handle.customId, SECRET));
			expect(await handle.promise).toEqual({ ok: true, value: SECRET });
		});

		test("an unwired port stays unwired and an unwired Discord channel answers undefined", () => {
			const { port } = capturing();
			const { requestSecretModal: _wired, ...bare } = port;
			expect(wrapped(bare).requestSecretModal).toBeUndefined();
			const unwired = new DiscordChannel(transport, { ownerUserId: OWNER });
			expect(unwired.requestSecretModal({ title: "t", label: "l" })).toBeUndefined();
			expect(wrapped(unwired).requestSecretModal?.({ title: "t", label: "l" })).toBeUndefined();
			const live = channel.requestSecretModal({ title: "t", label: "l" });
			expect(live).toBeDefined();
			live?.cancel();
		});
	});
});
