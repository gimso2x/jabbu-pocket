import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { createSecretService } from "../src/daemon/daemon-secret";
import { SECRET_MODAL_FIELD_ID } from "../src/discord/secret-modal";
import type { CreateMessageArgs, DiscordInteraction, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { clearSecretIndex, REDACTED, redact } from "../src/redact";
import { indexRuntimeSecrets } from "../src/safety/secret-index";
import { discordBinding, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { within } from "./helpers/within";

const ORIGIN = `discord/dm/${OWNER_DM}`;
const APP = "600000000000000000";
const WAIT_MS = 10_000;
// Plain low-entropy fixtures (>=16 chars for indexSecretValue) so gitleaks does not flag generic-api-key.
const VALUE = "dummy-modal-input-sample-value-one";
const TEST_VALUE = "dummy-modal-test-sample-value-two";
const USAGE_HINTS = ["!secret test", "!secret <이름>"];

/** Records the order of the calls whose order matters at shutdown: card edits, then the transport stop. */
class OrderedTransport extends WaitingDiscordTransport {
	readonly events: string[] = [];
	/** While set, a post that carries buttons (a secret card) fails; plain replies still go through. */
	failCards = false;

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		if (this.failCards && (args.components?.length ?? 0) > 0) throw new Error("card post failed");
		return super.createMessage(args);
	}

	override async editMessage(args: EditMessageArgs): Promise<void> {
		this.events.push(`edit:${args.content ?? ""}`);
		await super.editMessage(args);
	}

	override async stop(): Promise<void> {
		this.events.push("stop");
		await super.stop();
	}
}

describe("!secret", () => {
	let home: TestHome;
	let transport: OrderedTransport;
	let daemon: Daemon;
	let logs: string[];
	let seq: number;
	let unhandled: unknown[];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};

	beforeEach(async () => {
		clearSecretIndex();
		home = makeHome("jabbu-secret-cmd-");
		transport = new OrderedTransport();
		logs = [];
		seq = 0;
		unhandled = [];
		process.on("unhandledRejection", onUnhandled);
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			// Identity redaction: a leak must show in the raw log line, not be hidden by the value index.
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact: (text) => text }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		process.off("unhandledRejection", onUnhandled);
		await daemon.stop();
		home.remove();
		clearSecretIndex();
	});

	const ask = (arg: string) =>
		daemon.inject({ origin: ORIGIN, asOwner: true, text: arg === "" ? "!secret" : `!secret ${arg}` });

	const replies = (needle: string): number => transport.posts((text) => text.includes(needle)).length;

	/** Injects `!secret <arg>` and waits for the (count-th) reply post that contains `needle`. */
	async function replyTo(arg: string, needle: string): Promise<string> {
		const before = replies(needle);
		await ask(arg);
		await within(
			transport.waitForPosts((text) => text.includes(needle), before + 1),
			WAIT_MS,
			`reply ${needle}`,
		);
		return transport.posts((text) => text.includes(needle))[before]?.content ?? "";
	}

	const cards = (): Extract<(typeof transport.calls)[number], { method: "createMessage" }>[] =>
		transport.posts().filter((call) => (call.components?.length ?? 0) > 0 && call.content?.startsWith("🔒") === true);

	function customIdOf(call: CreateMessageArgs): string {
		const found = /"custom_id":"([^"]+)"/.exec(JSON.stringify(call.components));
		if (found?.[1] === undefined) throw new Error("card carries no button custom_id");
		return found[1];
	}

	/** Starts `!secret <arg>` and returns the posted card's message id and modal custom id. */
	async function openCard(
		arg: string,
		needle = "비밀 입력 카드를 보냈습니다",
	): Promise<{ messageId: string; customId: string }> {
		const known = cards().length;
		await replyTo(arg, needle);
		const card = cards()[known];
		if (card === undefined) throw new Error("no secret card posted");
		return { messageId: card.id, customId: customIdOf(card) };
	}

	function interaction(type: 3 | 5, data: Record<string, unknown>, messageId?: string): DiscordInteraction {
		seq += 1;
		const id = String(810_000_000_000_000_000n + BigInt(seq));
		return {
			id,
			application_id: APP,
			type,
			token: `tok-${id}`,
			channel_id: OWNER_DM,
			user: { id: OWNER },
			data,
			...(messageId === undefined ? {} : { message: { id: messageId, channel_id: OWNER_DM } }),
		};
	}

	/** The owner presses the card's button (type 3) and submits the modal (type 5) with `value`. */
	async function submit(card: { messageId: string; customId: string }, value: string): Promise<void> {
		await transport.emitInteraction(interaction(3, { custom_id: card.customId, component_type: 2 }, card.messageId));
		await transport.emitInteraction(
			interaction(5, {
				custom_id: card.customId,
				components: [{ type: 1, components: [{ type: 4, custom_id: SECRET_MODAL_FIELD_ID, value }] }],
			}),
		);
	}

	const waitEdit = (messageId: string, needle: string) =>
		within(
			transport.waitForCall(
				(call) =>
					call.method === "editMessage" && call.messageId === messageId && (call.content ?? "").includes(needle),
			),
			WAIT_MS,
			`card edit ${needle}`,
		);

	const secretsDir = (): string => join(home.dir, "secrets");

	/** Everything the daemon persisted or sent: transport calls, log lines and the ledger files (read after stop). */
	async function leakSurfaces(): Promise<string[]> {
		await daemon.stop();
		const db = readdirSync(home.dir)
			.filter((name) => name.startsWith("jabbu.db"))
			.map((name) => readFileSync(join(home.dir, name)).toString("latin1"));
		return [JSON.stringify(transport.calls), logs.join("\n"), ...db];
	}

	test("no argument answers with the usage line", async () => {
		const reply = await replyTo("", "사용법");
		for (const hint of USAGE_HINTS) expect(reply).toContain(hint);
		expect(cards()).toHaveLength(0);
	});

	test("invalid and reserved names are rejected before any card is posted", async () => {
		for (const name of ["../x", "a..b", ".env", "a/b", "a\\b", "a b", "x".repeat(65)]) {
			expect(await replyTo(name, "이름은 영문")).toContain("64자 이하");
		}
		await replyTo("discord-bot-token", "봇 토큰 파일");
		expect(cards()).toHaveLength(0);
		expect(readdirSync(secretsDir())).toEqual(["discord-bot-token"]);
	});

	test("the configured bot token file's basename is rejected too", async () => {
		const tokenFile = join(secretsDir(), "bot.token");
		renameSync(join(secretsDir(), "discord-bot-token"), tokenFile);
		const other = new OrderedTransport();
		const second = testDaemon({
			config: {
				...home.config,
				channels: { discord: { ownerUserId: OWNER, applicationId: APP, botTokenFile: tokenFile } },
			},
			channels: [discordBinding(other)],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
		});
		await daemon.stop(); // one daemon at a time on the home's ledger
		await second.start();
		try {
			await second.inject({ origin: ORIGIN, asOwner: true, text: "!secret bot.token" });
			await within(
				other.waitForPosts((text) => text.includes("봇 토큰 파일")),
				WAIT_MS,
				"token file refusal",
			);
			expect(other.posts().filter((call) => (call.components?.length ?? 0) > 0)).toHaveLength(0);
		} finally {
			await second.stop();
		}
	});

	test("a non-Discord origin is rejected", async () => {
		const service = createSecretService({} as DaemonContext);
		expect(await service.request("web/dm/w_abcdefgh1", "w_abcdefgh1:1", "test")).toContain("Discord 대화에서만");
		expect(await service.request("web/dm/w_abcdefgh1", "w_abcdefgh1:1", "api-key")).toContain("Discord 대화에서만");
		service.stop();
	});

	test("!secret test confirms the modal without saving or indexing the value", async () => {
		const card = await openCard("test");
		expect(transport.posts((text) => text.includes("비밀 모달 테스트"))).toHaveLength(1);
		await submit(card, TEST_VALUE);
		const edit = await waitEdit(card.messageId, "테스트 완료");
		expect(edit.method === "editMessage" ? edit.content : "").toBe(
			`✅ 테스트 완료 — 비밀값 ${TEST_VALUE.length}자 안전 수신 (저장 안 함, 로그·DB 미기록)`,
		);
		expect(readdirSync(secretsDir())).toEqual(["discord-bot-token"]);
		expect(redact(`v ${TEST_VALUE}`)).toBe(`v ${TEST_VALUE}`);
		for (const surface of await leakSurfaces()) expect(surface).not.toContain(TEST_VALUE);
	});

	test("a second concurrent request for the same name is refused, for test and for a file", async () => {
		await openCard("test");
		expect(await replyTo("test", "이미 진행 중")).toContain("테스트");
		await openCard("api-key");
		expect(await replyTo("api-key", "이미 진행 중")).toContain("secrets/api-key");
		expect(cards()).toHaveLength(2);
	});

	test("!secret <name> saves the trimmed value at 0600, warns about an overwrite, indexes it and survives a restart reindex", async () => {
		writeFileSync(join(secretsDir(), "api-key"), "old-value\n", { mode: 0o600 });
		const card = await openCard("api-key");
		const posted = cards().find((call) => call.id === card.messageId);
		expect(posted?.content).toContain("⚠️ 기존 secrets/api-key 파일을 덮어씁니다");

		await submit(card, `  ${VALUE}\n`);
		const edit = await waitEdit(card.messageId, "저장 완료");
		expect(edit.method === "editMessage" ? edit.content : "").toBe(
			`✅ secrets/api-key 저장 완료 (${VALUE.length}자, 0600)`,
		);
		expect(edit.method === "editMessage" ? edit.components : undefined).toEqual([]);

		const file = join(secretsDir(), "api-key");
		expect(readFileSync(file, "utf8")).toBe(VALUE);
		expect(lstatSync(file).mode & 0o777).toBe(0o600);
		expect(readdirSync(secretsDir()).sort()).toEqual(["api-key", "discord-bot-token"]);
		expect(redact(`v ${VALUE}`)).toBe(`v ${REDACTED}`);

		clearSecretIndex();
		expect(redact(`v ${VALUE}`)).toBe(`v ${VALUE}`);
		indexRuntimeSecrets(
			home.config,
			{ HOME: home.dir },
			createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		);
		expect(redact(`v ${VALUE}`)).toBe(`v ${REDACTED}`);

		for (const surface of await leakSurfaces()) expect(surface).not.toContain(VALUE);
	});

	test("a new file name has no overwrite warning", async () => {
		const card = await openCard("fresh-key");
		expect(cards().find((call) => call.id === card.messageId)?.content).not.toContain("덮어씁니다");
	});

	test("a whitespace-only value is refused by the modal and nothing is written; a real value then saves", async () => {
		const card = await openCard("blank-key");
		await submit(card, "   \n ");
		const invalid = transport.calls.filter(
			(call) =>
				call.method === "respondInteraction" && JSON.stringify(call.response).includes("입력 형식이 올바르지 않습니다"),
		);
		expect(invalid).toHaveLength(1);
		expect(existsSync(join(secretsDir(), "blank-key"))).toBe(false);
		expect(transport.calls.some((call) => call.method === "editMessage" && call.messageId === card.messageId)).toBe(
			false,
		);
		await submit(card, VALUE);
		await waitEdit(card.messageId, "저장 완료");
		expect(readFileSync(join(secretsDir(), "blank-key"), "utf8")).toBe(VALUE);
	});

	test("a save failure reports the error code only, logs it, and the daemon keeps running", async () => {
		const card = await openCard("api-key");
		// The secrets directory becomes a symlink after the card was posted: the save refuses to follow it.
		const real = join(home.dir, "secrets-real");
		renameSync(secretsDir(), real);
		symlinkSync(real, secretsDir());
		await submit(card, VALUE);
		const edit = await waitEdit(card.messageId, "저장 실패");
		expect(edit.method === "editMessage" ? edit.content : "").toBe("❌ secrets/api-key 저장 실패 (ELOOP)");
		expect(existsSync(join(real, "api-key"))).toBe(false);
		expect(logs.some((line) => line.includes("secret_command_save_failed") && line.includes("ELOOP"))).toBe(true);
		expect(logs.some((line) => line.includes("daemon_fatal"))).toBe(false);
		expect(redact(`v ${VALUE}`)).toBe(`v ${VALUE}`);
		for (const surface of await leakSurfaces()) expect(surface).not.toContain(VALUE);
		expect(unhandled).toEqual([]);
	});

	test("a card that cannot be posted answers with a failure reply and frees the name", async () => {
		transport.failCards = true;
		expect(await replyTo("test", "게시하지 못했습니다")).toContain("테스트");
		expect(cards()).toHaveLength(0);
		expect(logs.some((line) => line.includes("secret_command_failed"))).toBe(true);
		expect(logs.some((line) => line.includes("daemon_fatal"))).toBe(false);
		transport.failCards = false;
		await openCard("test");
		expect(cards()).toHaveLength(1);
		expect(unhandled).toEqual([]);
	});

	test("stop edits a pending modal card to 취소됨 before the transport stops, and stops cleanly", async () => {
		const card = await openCard("test");
		await within(daemon.stop(), WAIT_MS, "daemon stop");
		const edited = transport.events.indexOf("edit:🚫 취소됨");
		const stopped = transport.events.indexOf("stop");
		expect(edited).toBeGreaterThanOrEqual(0);
		expect(stopped).toBeGreaterThan(edited);
		const edit = transport.calls.find((call) => call.method === "editMessage" && call.messageId === card.messageId);
		expect(edit?.method === "editMessage" ? edit.components : undefined).toEqual([]);
		expect(logs.some((line) => line.includes("daemon_fatal"))).toBe(false);
		expect(unhandled).toEqual([]);
	});

	test("a missing secrets directory is created 0700 on save", async () => {
		const card = await openCard("api-key");
		renameSync(secretsDir(), join(home.dir, "secrets-moved"));
		await submit(card, VALUE);
		await waitEdit(card.messageId, "저장 완료");
		expect(lstatSync(secretsDir()).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(secretsDir(), "api-key"), "utf8")).toBe(VALUE);
	});
});
