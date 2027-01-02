// One-time secret input through a Discord modal: pending requests expire, cancel, or are consumed atomically.
import { randomBytes } from "node:crypto";
import {
	DEFAULT_SECRET_MODAL_TTL_MS,
	type SecretModalHandle,
	type SecretModalOptions,
	type SecretModalResult,
} from "../channel/port";
import { DENIED_TEXT } from "../channel/text";
import type { AdapterClock } from "../channel/types";
import { isOwner } from "../core/normalize";
import type { Logger } from "../log";
import { isRecord } from "../omp/type-guards";
import { ackInteraction } from "./interaction-ack";
import type { DiscordInteraction, DiscordTransport, InteractionResponse } from "./transport";

export const SECRET_MODAL_PREFIX = "jabbu:secret:";
export const SECRET_MODAL_FIELD_ID = "secret_value";
/** @public Modal outcome type kept available from this module for Discord callers. */
export type { SecretModalHandle, SecretModalOptions, SecretModalResult };
export { DEFAULT_SECRET_MODAL_TTL_MS };

export interface SecretModalDeps {
	broker: SecretModalBroker;
	transport: DiscordTransport;
	clock: AdapterClock;
	log: Logger;
	ownerUserId: string;
	/** Servers whose secret modals are taken (`channels.discord.guildIds`), read per interaction: a reload changes it. */
	guildIds?: (() => ReadonlySet<string> | undefined) | undefined;
}

interface NormalizedSecretModalOptions {
	title: string;
	label: string;
	placeholder?: string;
	minLength: number;
	maxLength: number;
	ttlMs: number;
}

interface PendingSecretModal {
	options: NormalizedSecretModalOptions;
	timer: ReturnType<typeof setTimeout>;
	settle: (result: SecretModalResult) => void;
}

const TITLE_MAX = 45;
const LABEL_MAX = 45;
const PLACEHOLDER_MAX = 100;
const LENGTH_MAX = 4000;

const BUTTON = 3;
const MODAL_SUBMIT = 5;
const CHANNEL_MESSAGE = 4;
const MODAL_RESPONSE = 9;
const EPHEMERAL = 64;
const EXPIRED_TEXT = "만료되었거나 이미 처리된 요청입니다.";
const GUILD_DENIED_TEXT = "이 서버에서는 비밀 입력을 받지 않습니다";
const INVALID_INPUT_TEXT = "입력 형식이 올바르지 않습니다. 다시 시도해 주세요.";
const ACK_TEXT = "✅ 입력을 안전하게 전달했습니다.";

function normalizeOptions(options: SecretModalOptions): NormalizedSecretModalOptions {
	const title = typeof options.title === "string" ? options.title.trim() : "";
	if (title.length < 1 || title.length > TITLE_MAX) throw new Error("secret modal title must be 1-45 characters");
	const label = typeof options.label === "string" ? options.label.trim() : "";
	if (label.length < 1 || label.length > LABEL_MAX) throw new Error("secret modal label must be 1-45 characters");
	let placeholder: string | undefined;
	if (options.placeholder !== undefined) {
		if (typeof options.placeholder !== "string") throw new Error("secret modal placeholder must be a string");
		const trimmed = options.placeholder.trim();
		if (trimmed.length > PLACEHOLDER_MAX) throw new Error("secret modal placeholder must be at most 100 characters");
		if (trimmed !== "") placeholder = trimmed;
	}
	const minLength = options.minLength ?? 1;
	if (!Number.isInteger(minLength) || minLength < 1 || minLength > LENGTH_MAX)
		throw new Error("secret modal minLength must be an integer 1-4000");
	const maxLength = options.maxLength ?? LENGTH_MAX;
	if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > LENGTH_MAX)
		throw new Error("secret modal maxLength must be an integer 1-4000");
	if (minLength > maxLength) throw new Error("secret modal minLength must be <= maxLength");
	const ttlMs = options.ttlMs ?? DEFAULT_SECRET_MODAL_TTL_MS;
	if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0)
		throw new Error("secret modal ttlMs must be a positive finite number");
	return {
		title,
		label,
		...(placeholder !== undefined ? { placeholder } : {}),
		minLength,
		maxLength,
		ttlMs,
	};
}

export class SecretModalBroker {
	readonly #entries = new Map<string, PendingSecretModal>();
	#disposed = false;

	register(options: SecretModalOptions): SecretModalHandle {
		const normalized = normalizeOptions(options);
		const customId = this.#newCustomId();
		if (this.#disposed) {
			const disposed: SecretModalResult = { ok: false, reason: "disposed" };
			return { customId, promise: Promise.resolve(disposed), cancel: () => {} };
		}
		const pending = Promise.withResolvers<SecretModalResult>();
		let settled = false;
		const settle = (result: SecretModalResult): void => {
			if (settled) return;
			settled = true;
			pending.resolve(result);
		};
		const timer = setTimeout(() => {
			const entry = this.#entries.get(customId);
			if (entry === undefined || entry.settle !== settle) return;
			this.#entries.delete(customId);
			settle({ ok: false, reason: "expired" });
		}, normalized.ttlMs);
		timer.unref();
		this.#entries.set(customId, { options: normalized, timer, settle });
		let cancelled = false;
		const cancel = (): void => {
			if (cancelled) return;
			cancelled = true;
			clearTimeout(timer);
			const entry = this.#entries.get(customId);
			if (entry !== undefined && entry.settle === settle) this.#entries.delete(customId);
			settle({ ok: false, reason: "cancelled" });
		};
		return { customId, promise: pending.promise, cancel };
	}

	peek(customId: string): NormalizedSecretModalOptions | undefined {
		const entry = this.#entries.get(customId);
		return entry === undefined ? undefined : { ...entry.options };
	}

	consume(customId: string, value: string): boolean {
		const entry = this.#entries.get(customId);
		if (entry === undefined) return false;
		this.#entries.delete(customId);
		clearTimeout(entry.timer);
		entry.settle({ ok: true, value });
		return true;
	}

	dispose(): void {
		this.#disposed = true;
		const entries = [...this.#entries.values()];
		this.#entries.clear();
		for (const entry of entries) {
			clearTimeout(entry.timer);
			entry.settle({ ok: false, reason: "disposed" });
		}
	}

	#newCustomId(): string {
		let customId = "";
		do {
			customId = SECRET_MODAL_PREFIX + randomBytes(16).toString("hex");
		} while (this.#entries.has(customId));
		return customId;
	}
}

export function isSecretModalCustomId(customId: unknown): customId is string {
	return (
		typeof customId === "string" &&
		customId.startsWith(SECRET_MODAL_PREFIX) &&
		customId.length > SECRET_MODAL_PREFIX.length
	);
}

export function buildSecretModalResponse(options: SecretModalOptions, customId: string): InteractionResponse {
	const normalized = normalizeOptions(options);
	return {
		type: MODAL_RESPONSE,
		data: {
			custom_id: customId,
			title: normalized.title,
			components: [
				{
					type: 1,
					components: [
						{
							type: 4,
							custom_id: SECRET_MODAL_FIELD_ID,
							label: normalized.label,
							style: 1,
							required: true,
							min_length: normalized.minLength,
							max_length: normalized.maxLength,
							...(normalized.placeholder !== undefined ? { placeholder: normalized.placeholder } : {}),
						},
					],
				},
			],
		},
	};
}

function findComponentValue(node: unknown, customId: string, seen: WeakSet<object>): string | undefined {
	if (Array.isArray(node)) {
		if (seen.has(node)) return undefined;
		seen.add(node);
		for (const item of node) {
			const found = findComponentValue(item, customId, seen);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	if (!isRecord(node) || seen.has(node)) return undefined;
	seen.add(node);
	if (node.custom_id === customId) return typeof node.value === "string" ? node.value : undefined;
	if (node.components !== undefined) return findComponentValue(node.components, customId, seen);
	return undefined;
}

export function extractSecretModalValue(
	components: readonly unknown[] | undefined,
	customId = SECRET_MODAL_FIELD_ID,
): string | undefined {
	if (!Array.isArray(components)) return undefined;
	return findComponentValue(components, customId, new WeakSet<object>());
}

function ephemeralResponse(content: string): InteractionResponse {
	return { type: CHANNEL_MESSAGE, data: { content, flags: EPHEMERAL } };
}

export async function handleSecretModalInteraction(
	deps: SecretModalDeps,
	interaction: DiscordInteraction,
): Promise<"acked" | "failed-definitive" | "failed-ambiguous" | undefined> {
	try {
		const customId = interaction.data?.custom_id;
		if (!isSecretModalCustomId(customId)) return undefined;
		const respond = (response: InteractionResponse) =>
			ackInteraction(deps.transport, deps.clock, deps.log, interaction, response);
		const userId = (interaction.member?.user ?? interaction.user)?.id ?? "";
		if (!isOwner(userId, deps.ownerUserId)) {
			deps.log.warn("secret_modal_denied", { user: userId });
			return await respond(ephemeralResponse(DENIED_TEXT));
		}
		const guildIds = deps.guildIds?.();
		if (interaction.guild_id !== undefined && guildIds !== undefined && !guildIds.has(interaction.guild_id)) {
			deps.log.warn("secret_modal_guild_denied", { guild: interaction.guild_id, id: interaction.id });
			return await respond(ephemeralResponse(GUILD_DENIED_TEXT));
		}
		if (interaction.type === BUTTON) {
			const options = deps.broker.peek(customId);
			if (options === undefined) return await respond(ephemeralResponse(EXPIRED_TEXT));
			return await respond(buildSecretModalResponse(options, customId));
		}
		if (interaction.type === MODAL_SUBMIT) {
			const options = deps.broker.peek(customId);
			if (options === undefined) return await respond(ephemeralResponse(EXPIRED_TEXT));
			const data: unknown = interaction.data;
			const components = isRecord(data) && Array.isArray(data.components) ? data.components : undefined;
			const value = extractSecretModalValue(components, SECRET_MODAL_FIELD_ID);
			if (
				value === undefined ||
				value.trim().length === 0 ||
				value.length < options.minLength ||
				value.length > options.maxLength
			) {
				return await respond(ephemeralResponse(INVALID_INPUT_TEXT));
			}
			if (!deps.broker.consume(customId, value)) return await respond(ephemeralResponse(EXPIRED_TEXT));
			return await respond(ephemeralResponse(ACK_TEXT));
		}
		return undefined;
	} catch {
		deps.log.warn("secret_modal_failed", { id: interaction.id });
		return undefined;
	}
}
