import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROTATION_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import type { SessionMismatchInfo } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { agyRuntime } from "../src/daemon/agy-runtime";
import { formatSessionMismatchNotice } from "../src/daemon/notices";
import type { BotDriverFactoryDeps, CreateOriginDriverInput } from "../src/daemon/runtime-types";
import { createLogger } from "../src/log";
import type { AgyAccountPool } from "../src/omp/agy-account-pool";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { AgyFallbackDriver } from "../src/omp/agy-fallback-driver";
import { latestRotationContext } from "../src/omp/agy-quota";
import type { OmpSessionDriver } from "../src/omp/driver";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import { redact } from "../src/redact";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const FAKE_AGY = join(import.meta.dir, "helpers", "fake-agy.ts");
const CHANNEL = "300000000000000001";
const ORIGIN = `discord/ch/${CHANNEL}/t/400000000000000001`;
const THREAD = `${CHANNEL}:400000000000000001`;

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const script = (path: string, body: string): string => {
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
};

/** A conversation on the real mailbox and agy driver over the fake `agy acp`; `env` applies to the next child. */
function conversation(wrapped: boolean, options: { context?: boolean } = {}) {
	const root = trackedTempDir(tempDirs, "jabbu-agy-session-");
	const executable = script(join(root, "agy"), `exec "${process.execPath}" "${FAKE_AGY}" "$@"`);
	const logFile = join(root, "agy.log");
	writeFileSync(logFile, "");
	mkdirSync(join(root, "ws"));
	let now = 1_000_000;
	const clock = { now: () => now++ };
	const store = openBotStore(join(root, "jabbu.db"), clock);
	store.ensureOrigin(`discord/ch/${CHANNEL}`, join(root, "channel"));
	store.recordInbound({
		originKey: `discord/ch/${CHANNEL}`,
		platformMessageId: `${CHANNEL}:1`,
		textRef: "배포 스크립트 경로는 scripts/deploy.sh",
		threadRef: `${CHANNEL}:900`,
	});
	const env: Record<string, string> = {};
	const notices: SessionMismatchInfo[] = [];
	let settled = Promise.withResolvers<void>();
	const log = createLogger({ sink: () => {}, clock, redact });
	const createDriver = (originKey: string, sessionDir: string): OmpSessionDriver => {
		const rotationContext = () => (options.context === false ? null : latestRotationContext(store, originKey, log));
		const agy = new AgyOmpDriver({
			agyExecutable: executable,
			cwd: join(root, "ws"),
			sessionDir,
			startupTimeoutMs: 10_000,
			env: { FAKE_AGY_LOG: logFile, ...env },
			baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
			rotationContext,
		});
		if (!wrapped) return agy;
		return new AgyFallbackDriver({
			agy,
			createFallback: () => {
				throw new Error("no fallback expected");
			},
			fallbackModel: "example/model",
			now: () => clock.now(),
			rotationContext,
		});
	};
	const router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		log,
		sessionsRoot: join(root, "sessions"),
		statusProvider: () => "ok",
		recallEnabled: () => true,
		idleStopMs: 1_000,
		onTurnSettled: () => settled.resolve(),
		onSessionMismatch: (info) => notices.push(info),
		driverFactory: createDriver,
	});
	cleanups.push(async () => {
		await router.close();
		store.close();
	});
	let turns = 0;
	return {
		env,
		notices,
		/** Another driver of the same conversation, as boot recovery opens one. */
		openDriver: (): OmpSessionDriver => createDriver(ORIGIN, store.getOrigin(ORIGIN)?.sessionDir ?? ""),
		async turn(text: string): Promise<void> {
			settled = Promise.withResolvers<void>();
			const platformMessageId = `${CHANNEL}:${1000 + ++turns}`;
			await router.route({ platformMessageId, originKey: ORIGIN, ownerVerified: true, text, threadRef: THREAD });
			await within(settled.promise, 20_000, `the turn of "${text}"`);
		},
		/** Stops the idle child; the next turn starts one that resumes the pointed-at session. */
		async stopChild(): Promise<void> {
			now += 3_600_000;
			await router.mailbox(ORIGIN).sweepIdle();
		},
		/** The text of every `session/prompt` agy received, in order. */
		prompts: (): string[] =>
			readFileSync(logFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.dir === "in" && entry.message?.method === "session/prompt")
				.map((entry) => String(entry.message.params.prompt[0].text)),
	};
}

const lastPrompt = (chat: { prompts(): string[] }): string => chat.prompts().at(-1) ?? "";

describe.each([
	["agy driver", false],
	["agy driver behind the model fallback", true],
])("a lost agy session (%s)", (_name, wrapped) => {
	test("a lost trajectory resends the prompt with the earlier exchange and tells the owner once", async () => {
		const chat = conversation(wrapped);
		await chat.turn("my codename is BLUEFISH");
		await chat.stopChild();
		await chat.turn("@lostload what is my codename?");
		expect(lastPrompt(chat)).toStartWith(ROTATION_CONTEXT_HEADER);
		expect(lastPrompt(chat)).toContain("my codename is BLUEFISH");
		expect(lastPrompt(chat)).toContain("@lostload what is my codename?");
		expect(chat.notices).toMatchObject([{ originKey: ORIGIN, threadRef: THREAD, lost: true }]);

		await chat.turn("and again");
		expect(lastPrompt(chat)).not.toContain(ROTATION_CONTEXT_HEADER);
		expect(chat.notices).toHaveLength(1);
	}, 60_000);

	test("a refused session/load sends the earlier exchange to the new session and tells the owner once", async () => {
		const chat = conversation(wrapped);
		await chat.turn("my codename is BLUEFISH");
		await chat.stopChild();
		chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
		await chat.turn("what is my codename?");
		expect(lastPrompt(chat)).toStartWith(ROTATION_CONTEXT_HEADER);
		expect(lastPrompt(chat)).toContain("my codename is BLUEFISH");
		expect(chat.notices).toMatchObject([{ originKey: ORIGIN, threadRef: THREAD, lost: true }]);

		await chat.turn("and again");
		expect(lastPrompt(chat)).not.toContain(ROTATION_CONTEXT_HEADER);
		expect(chat.notices).toHaveLength(1);
	}, 60_000);

	test("the first conversation and a normal resume add no context and no notice", async () => {
		const chat = conversation(wrapped);
		await chat.turn("my codename is BLUEFISH");
		await chat.stopChild();
		await chat.turn("what is my codename?");
		expect(chat.prompts().filter((text) => text.includes(ROTATION_CONTEXT_HEADER))).toEqual([]);
		expect(chat.notices).toEqual([]);
	}, 60_000);
});

test("a command goes to the new session bare and the next message carries the context", async () => {
	const chat = conversation(false);
	await chat.turn("my codename is BLUEFISH");
	await chat.stopChild();
	chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
	await chat.turn("/skill:note go");
	expect(lastPrompt(chat)).toBe("/skill:note go");
	await chat.turn("what is my codename?");
	expect(lastPrompt(chat)).toStartWith(ROTATION_CONTEXT_HEADER);
}, 60_000);

test("a context put off by a command outlives the child", async () => {
	const chat = conversation(false);
	await chat.turn("my codename is BLUEFISH");
	await chat.stopChild();
	chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
	await chat.turn("/skill:note go");
	await chat.stopChild();
	delete chat.env.FAKE_AGY_UNKNOWN_SESSION;
	await chat.turn("what is my codename?");
	expect(lastPrompt(chat)).toStartWith(ROTATION_CONTEXT_HEADER);
	expect(chat.notices).toHaveLength(1);
	await chat.stopChild();
	await chat.turn("and again");
	expect(lastPrompt(chat)).not.toContain(ROTATION_CONTEXT_HEADER);
}, 60_000);

test.each([
	["agy driver", false],
	["agy driver behind the model fallback", true],
])(
	"a loss nobody listened to is told by the next driver (%s)",
	async (_name, wrapped) => {
		const chat = conversation(wrapped);
		await chat.turn("my codename is BLUEFISH");
		await chat.stopChild();
		// Boot recovery opens the session and stops without subscribing to events.
		chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
		const unheard = chat.openDriver();
		await unheard.start();
		await unheard.stop();
		delete chat.env.FAKE_AGY_UNKNOWN_SESSION;
		await chat.turn("what is my codename?");
		expect(lastPrompt(chat)).toStartWith(ROTATION_CONTEXT_HEADER);
		expect(chat.notices).toMatchObject([{ lost: true }]);
		await chat.stopChild();
		await chat.turn("and again");
		expect(lastPrompt(chat)).not.toContain(ROTATION_CONTEXT_HEADER);
		expect(chat.notices).toHaveLength(1);
	},
	60_000,
);

test("a lost session with nothing to hand over sends the text alone and still tells the owner", async () => {
	const chat = conversation(false, { context: false });
	await chat.turn("first");
	await chat.stopChild();
	chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
	await chat.turn("second");
	expect(lastPrompt(chat)).not.toContain(ROTATION_CONTEXT_HEADER);
	expect(lastPrompt(chat)).toEndWith("second");
	expect(chat.notices).toHaveLength(1);
}, 60_000);

test("the lost-session notice says that earlier work may have run, without session ids", () => {
	const info = { originKey: ORIGIN, threadRef: THREAD, expected: "fake-old-session", actual: "" };
	const notice = formatSessionMismatchNotice({ ...info, lost: true });
	expect(notice).toContain("이미 실행됐을 수 있습니다");
	expect(notice).not.toContain("fake-old-session");
});

const RECALL_QUESTION = "아까 배포 스크립트 경로 뭐였지";
const RECALLED = "배포 스크립트 경로는 scripts/deploy.sh";

test("recall already sent is not repeated while the conversation lasts", async () => {
	const chat = conversation(false);
	await chat.turn(RECALL_QUESTION);
	expect(lastPrompt(chat)).toContain(RECALLED);
	await chat.turn(RECALL_QUESTION);
	// The second prompt carries no recall block; the fake agy keeps no history of its own.
	expect(lastPrompt(chat)).not.toContain(RECALLED);
}, 60_000);

test("recall is sent again after the conversation rotated", async () => {
	const chat = conversation(false, { context: false });
	await chat.turn(`@full ${RECALL_QUESTION}`);
	expect(lastPrompt(chat)).toContain(RECALLED);
	await chat.turn(RECALL_QUESTION);
	expect(lastPrompt(chat)).toContain(RECALLED);
}, 60_000);

test("recall is sent again after the session was lost", async () => {
	const chat = conversation(false, { context: false });
	await chat.turn(RECALL_QUESTION);
	await chat.stopChild();
	chat.env.FAKE_AGY_UNKNOWN_SESSION = "1";
	await chat.turn(RECALL_QUESTION);
	expect(lastPrompt(chat)).toContain(RECALLED);
}, 60_000);

/** The argv the fallback omp child of an agy conversation is started with, every pool account being blocked. */
async function fallbackConfigArgs(ownerOverlay: string | undefined): Promise<string[]> {
	const root = trackedTempDir(tempDirs, "jabbu-agy-fallback-argv-");
	const argvFile = join(root, "argv");
	// Passes the version probe, then records the rpc child's arguments and dies.
	const ompExecutable = script(
		join(root, "omp"),
		`[ "$1" = --version ] && echo omp/999.0.0 && exit 0\nprintf '%s\\n' "$@" >> "${argvFile}"\nexit 1`,
	);
	const clock = { now: () => 1_000_000 };
	const blocked: Pick<AgyAccountPool, "selectAvailable" | "soonestReset"> = {
		selectAvailable: () => null,
		soonestReset: () => undefined,
	};
	const input = {
		origin: ORIGIN,
		sessionDir: join(root, "session"),
		systemPrompt: "TEST system prompt",
		unattended: false,
		config: {
			agent: "agy",
			agyExecutable: "/bin/true",
			agyAccounts: { dir: join(root, "accounts"), fallbackModel: "example/model" },
			ompExecutable,
			homeDir: root,
			timezone: "Asia/Seoul",
			...(ownerOverlay === undefined ? {} : { ompConfigOverlay: ownerOverlay }),
		},
		deps: {
			agyPool: blocked as AgyAccountPool,
			ompModel: {},
			cwdFor: () => root,
			rotationContextFor: () => null,
			botRpcEnv: () => ({ env: {} }),
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
		} as Partial<BotDriverFactoryDeps>,
	} as CreateOriginDriverInput;
	const driver = agyRuntime.createDriver(input);
	const final = Promise.withResolvers<void>();
	driver.onFinal(() => final.resolve());
	await driver.start();
	await driver.prompt("hello");
	await within(final.promise, 20_000, "the failed fallback turn");
	await driver.stop();
	const argv = readFileSync(argvFile, "utf8").split("\n");
	return argv.filter((_arg, i) => argv[i - 1] === "--config");
}

test("the fallback child gets the hosted overlay ahead of the owner's", async () => {
	expect((await fallbackConfigArgs("/nonexistent/owner.yml")).slice(0, 2)).toEqual([
		hostedOmpOverlayPath(),
		"/nonexistent/owner.yml",
	]);
}, 60_000);

test("the fallback child gets the hosted overlay without an owner overlay", async () => {
	expect(new Set(await fallbackConfigArgs(undefined))).toEqual(new Set([hostedOmpOverlayPath()]));
}, 60_000);
