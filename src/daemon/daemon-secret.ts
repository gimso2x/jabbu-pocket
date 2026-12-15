// `!secret`과 `jabbu_request_secret`을 데몬에 잇는다: 모달로 받은 비밀값을 `<homeDir>/secrets/<이름>`에 0600으로 저장하거나
// (`test`는 길이만 확인) 채팅·로그·DB에 값을 남기지 않는다.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import type { ChannelPort, MessageRef, SecretModalResult } from "../channel/port";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { indexSecretValue } from "../redact";
import type { ApprovalOrigin } from "../safety/approval";
import { approvalOf, type DaemonContext } from "./daemon-context";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USAGE = "사용법: `!secret test`(저장 없이 모달 확인) 또는 `!secret <이름>`(`secrets/<이름>` 파일에 저장)";

export interface SecretService {
	request(originKey: string, threadRef: string, arg: string): Promise<string>;
	/** Reserves `key` for one waiting modal (`<이름>` or `:ephemeral:<originKey>`); false when another request holds it. */
	tryAcquire(key: string): boolean;
	release(key: string): void;
	stop(): void;
	idle(): Promise<void>;
}

/** Result of inspecting a `secrets/<name>` target before asking: a regular file there is flagged for overwrite. */
export type SecretTarget = { ok: true; overwrite: boolean } | { ok: false; message: string };

/** errno 코드(`code` 문자열)나 오류 이름만: 메시지는 값·경로를 담을 수 있어 쓰지 않는다. */
export function errorCode(error: unknown): string {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string")
		return error.code;
	return error instanceof Error ? error.name : "EUNKNOWN";
}

function codedError(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** Why `name` cannot be a `secrets/<name>` file name (64 chars max, letter/digit start, no `..`), or undefined when it can. */
export function secretNameError(name: string): string | undefined {
	if (NAME_RE.test(name) && !name.includes("..")) return undefined;
	return `⚠️ 이름은 영문·숫자·\`.\`·\`_\`·\`-\`만 쓰는 64자 이하(영문·숫자로 시작, \`..\` 불가)여야 합니다. ${USAGE}`;
}

/** Refuses the bot's own token files: `secrets/discord-bot-token` and the configured `channels.discord.botTokenFile` basename. */
export function botTokenSecretError(ctx: DaemonContext, name: string): string | undefined {
	const tokenFile = ctx.options.config.channels.discord?.botTokenFile;
	if (name === "discord-bot-token" || (tokenFile !== undefined && name === basename(tokenFile)))
		return `⚠️ secrets/${name}은 봇 토큰 파일이라 덮어쓸 수 없습니다.`;
	return undefined;
}

/** Inspects `<homeDir>/secrets/<name>` without following symlinks: a regular file is flagged for overwrite, others refused. */
export function inspectSecretTarget(ctx: DaemonContext, name: string): SecretTarget {
	try {
		const st = lstatSync(join(ctx.options.config.homeDir, "secrets", name));
		if (st.isSymbolicLink() || !st.isFile())
			return { ok: false, message: `⚠️ secrets/${name}은 일반 파일이 아니라 덮어쓸 수 없습니다.` };
		return { ok: true, overwrite: true };
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT") return { ok: false, message: `⚠️ secrets/${name} 상태를 확인하지 못했습니다 (${code}).` };
		return { ok: true, overwrite: false };
	}
}

/** Writes `<homeDir>/secrets/<name>` atomically at 0600 (dir 0700, symlinks refused) and adds the value to the mask index. */
export function writeSecretFile(ctx: DaemonContext, name: string, value: string): void {
	const secretsDir = join(ctx.options.config.homeDir, "secrets");
	mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
	const st = lstatSync(secretsDir);
	if (st.isSymbolicLink()) throw codedError("ELOOP");
	if (!st.isDirectory()) throw codedError("ENOTDIR");
	chmodSync(secretsDir, 0o700);
	writeFileAtomic(join(secretsDir, name), value, { mode: 0o600, fsync: true });
	indexSecretValue(value);
}

const services = new WeakMap<DaemonContext, SecretService>();

export function createSecretService(ctx: DaemonContext): SecretService {
	let service = services.get(ctx);
	if (service === undefined) {
		service = new DaemonSecretService(ctx);
		services.set(ctx, service);
	}
	return service;
}

/** The one secret service of `ctx`: `!secret` and `jabbu_request_secret` share its name reservations. */
export function secretOf(ctx: DaemonContext): SecretService {
	return createSecretService(ctx);
}

class DaemonSecretService implements SecretService {
	readonly #ctx: DaemonContext;
	readonly #busy = new Set<string>();
	readonly #tracked = new Set<Promise<void>>();
	readonly #aborts = new Set<AbortController>();
	#stopped = false;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	tryAcquire(key: string): boolean {
		if (this.#busy.has(key)) return false;
		this.#busy.add(key);
		return true;
	}

	release(key: string): void {
		this.#busy.delete(key);
	}

	async request(originKey: string, threadRef: string, arg: string): Promise<string> {
		const ctx = this.#ctx;
		const name = arg.trim();
		if (name === "") return USAGE;
		if (this.#stopped) return "⚠️ 봇이 종료 중이라 비밀 입력을 열 수 없습니다.";
		if (name !== "test") {
			const invalid = secretNameError(name);
			if (invalid !== undefined) return invalid;
		}
		const chat = parseChatOrigin(originKey);
		if (chat === undefined || chat.platform !== "discord") return "⚠️ `!secret`은 Discord 대화에서만 쓸 수 있습니다.";
		const channel = chat.conversationId;
		const route = ctx.channels.forConversation(channel);
		if (route === undefined || route.port.requestSecretModal === undefined) {
			return "⚠️ 이 대화에서는 비밀 입력 모달을 열 수 없습니다.";
		}
		let overwrite = false;
		if (name !== "test") {
			const tokenError = botTokenSecretError(ctx, name);
			if (tokenError !== undefined) return tokenError;
			const target = inspectSecretTarget(ctx, name);
			if (!target.ok) return target.message;
			overwrite = target.overwrite;
		}
		if (!this.tryAcquire(name))
			return `⚠️ ${name === "test" ? "테스트" : `secrets/${name}`} 비밀 입력이 이미 진행 중입니다.`;
		const controller = new AbortController();
		this.#aborts.add(controller);
		const parsed = parseThreadRef(threadRef);
		const threadTs =
			parsed !== undefined && parsed.channel === channel && parsed.threadTs !== TOP_LEVEL_TS
				? parsed.threadTs
				: chat.threadId;
		const origin: ApprovalOrigin = { originKey, channel, ...(threadTs === undefined ? {} : { threadTs }) };
		const cardText =
			name === "test"
				? "🔒 비밀 모달 테스트\n아래 버튼을 눌러 모달에서 비밀값을 입력하세요. 저장하지 않고 길이만 확인합니다."
				: [
						`🔒 secrets/${name} 값 입력`,
						"아래 버튼을 눌러 모달에서 비밀값을 입력하세요. 비밀값을 채팅에 쓰지 마세요.",
						...(overwrite ? [`⚠️ 기존 secrets/${name} 파일을 덮어씁니다`] : []),
					].join("\n");
		const posted = Promise.withResolvers<MessageRef | undefined>();
		let cardRef: MessageRef | undefined;
		const flow = approvalOf(ctx).requestSecret(
			origin,
			{
				title: name === "test" ? "비밀값 테스트" : `secrets/${name}`,
				label: name === "test" ? "비밀값" : name,
				placeholder: "비밀값을 입력하세요",
			},
			{
				signal: controller.signal,
				cardText,
				indexValue: false,
				trackDialog: false,
				onPosted: (ref) => {
					cardRef = ref;
					posted.resolve(ref);
				},
			},
		);
		const tracked: Promise<void> = flow
			.then(async (result) => {
				posted.resolve(undefined);
				if (result === undefined) return;
				await this.#finish(originKey, name, route.port, cardRef, result);
			})
			.catch((error) => {
				posted.resolve(undefined);
				ctx.log.warn("secret_command_failed", {
					origin: originKey,
					name: name === "test" ? "test" : "file",
					code: errorCode(error),
				});
			})
			.finally(() => {
				this.release(name);
				this.#aborts.delete(controller);
				this.#tracked.delete(tracked);
			});
		this.#tracked.add(tracked);
		const card = await posted.promise;
		const label = name === "test" ? "테스트" : `secrets/${name}`;
		if (card === undefined) return `⚠️ ${label} 비밀 입력 카드를 게시하지 못했습니다.`;
		return `🔒 ${label} 비밀 입력 카드를 보냈습니다 — 카드의 버튼을 눌러 주세요.`;
	}

	async #finish(
		originKey: string,
		name: string,
		port: ChannelPort,
		card: MessageRef | undefined,
		result: SecretModalResult,
	): Promise<void> {
		const log = this.#ctx.log;
		if (!result.ok) {
			log.info("secret_command_closed", { origin: originKey, reason: result.reason });
			return;
		}
		if (name === "test") {
			const chars = result.value.length;
			log.info("secret_command_test", { origin: originKey, chars });
			await this.#edit(port, card, `✅ 테스트 완료 — 비밀값 ${chars}자 안전 수신 (저장 안 함, 로그·DB 미기록)`);
			return;
		}
		const trimmed = result.value.trim();
		if (trimmed === "") {
			log.info("secret_command_empty", { origin: originKey });
			await this.#edit(port, card, "⚠️ 비밀값이 비어 있어 저장하지 않았습니다.");
			return;
		}
		try {
			writeSecretFile(this.#ctx, name, trimmed);
			log.info("secret_command_saved", { origin: originKey, name, chars: trimmed.length });
			await this.#edit(port, card, `✅ secrets/${name} 저장 완료 (${trimmed.length}자, 0600)`);
		} catch (error) {
			const code = errorCode(error);
			log.warn("secret_command_save_failed", { origin: originKey, name, code });
			await this.#edit(port, card, `❌ secrets/${name} 저장 실패 (${code})`);
		}
	}

	async #edit(port: ChannelPort, card: MessageRef | undefined, text: string): Promise<void> {
		if (card === undefined) return;
		try {
			await port.edit(card, { text, buttons: [] });
		} catch (error) {
			this.#ctx.log.warn("secret_command_card_edit_failed", { code: errorCode(error) });
		}
	}

	stop(): void {
		this.#stopped = true;
		for (const controller of this.#aborts) controller.abort();
		this.#aborts.clear();
	}

	async idle(): Promise<void> {
		await Promise.allSettled([...this.#tracked]);
	}
}
