import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { ONBOARDING_CURSOR } from "../src/onboarding/state";
import { buildOnboardingTool } from "../src/onboarding/tools";
import { redact } from "../src/redact";
import { jabbuCli } from "../src/safety/prompt";
import { ownerDocsPrompt } from "../src/safety/prompt-files";
import { openStore, type Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000001";
const TOKEN = "xoxb-TEST-0";

let dir: string;
let notes: string;
let store: Store;
let now: number;
let seq: number;
let savedHome: string | undefined;

beforeEach(() => {
	savedHome = process.env.JABBU_HOME;
	dir = mkdtempSync(join(tmpdir(), "jabbu-brief-onboarding-"));
	notes = join(dir, "owner.md");
	now = 1_000;
	seq = 0;
	store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => now }, redact: (text) => text });
	store.ensureOrigin(ORIGIN, join(dir, "s"));
});

afterEach(() => {
	if (savedHome === undefined) delete process.env.JABBU_HOME;
	else process.env.JABBU_HOME = savedHome;
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const call = (params: Record<string, unknown>) =>
	buildOnboardingTool({
		originKey: ORIGIN,
		store,
		notesPath: notes,
		timezone: "Asia/Seoul",
		now: () => now,
		log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
	}).execute(params, { signal: new AbortController().signal });

const says = (text: string): void => {
	now += 10;
	store.recordInbound({ originKey: ORIGIN, platformMessageId: `m${++seq}`, textRef: text });
	now += 10;
};

const stored = (): string => store.getCursor(ONBOARDING_CURSOR) ?? "";

const consented = async (): Promise<void> => {
	await call({ op: "start" });
	says("네");
	await call({ op: "consent", reply: "yes", message: "네" });
};

describe("onboarding masks secrets on write", () => {
	test("a token in the summary reaches neither owner.md, the state nor the prompt", async () => {
		await consented();
		await call({ op: "finish", text: `PM, 배포 토큰 ${TOKEN}` });
		const prompt = ownerDocsPrompt(ORIGIN, { owner: notes }, undefined) ?? "";
		for (const text of [readFileSync(notes, "utf8"), stored(), prompt]) {
			expect(text).toContain("배포 토큰 [REDACTED]");
			expect(text).not.toContain(TOKEN);
		}
	});

	test("an ordinary summary is stored verbatim", async () => {
		await consented();
		await call({ op: "finish", text: "PM, 주 3회 회의" });
		expect(readFileSync(notes, "utf8")).toContain("\nPM, 주 3회 회의\n");
		expect(JSON.parse(stored()).summary).toBe("PM, 주 3회 회의");
	});

	test("reads, consent, tool and reopen words are masked in the state while the owner's real message still counts", async () => {
		const reopen = `다시 해 줘 ${TOKEN}`;
		says(reopen);
		await call({ op: "start", reopen: true, message: reopen });
		const yes = `네 ${TOKEN}`;
		says(yes);
		await call({ op: "consent", reply: "yes", message: yes });
		const allow = `허용 ${TOKEN}`;
		says(allow);
		await call({ op: "tool", name: "mail", reply: "allowed", reads: `제목 ${TOKEN}`, message: allow });
		expect(stored()).not.toContain(TOKEN);
		expect(JSON.parse(stored())).toMatchObject({
			reopenedBy: "다시 해 줘 [REDACTED]",
			consent: { message: "네 [REDACTED]" },
			tools: { mail: { reads: "제목 [REDACTED]", message: "허용 [REDACTED]" } },
		});
	});
});

describe("unreadable state refusal", () => {
	const refusal = async (): Promise<string> => {
		store.setCursor(ONBOARDING_CURSOR, "{broken");
		return call({ op: "start" }).then(
			() => "",
			(error: Error) => error.message,
		);
	};

	test("a second install is told to reset its own home", async () => {
		const home = join(dir, "second bot");
		process.env.JABBU_HOME = home;
		expect(await refusal()).toContain(`\`${jabbuCli({ JABBU_HOME: home })} onboarding --reset\``);
	});

	test("the default home keeps the short command", async () => {
		delete process.env.JABBU_HOME;
		expect(await refusal()).toContain("`jabbu-pocket onboarding --reset`");
	});
});
