import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProviderLimitFailureNotice } from "../src/channel/failure-notice";
import { healSessionFileFor } from "../src/core/mailbox-model-hold";
import { failedNotice } from "../src/core/mailbox-notices";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { createLogger } from "../src/log";
import { monitorRetryDelayMs } from "../src/monitors/retry-policy";
import { OmpDriverError, type OmpOpenResult } from "../src/omp/driver";
import { healSessionModelFile } from "../src/omp/session-heal";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const ORIGIN = "discord/dm/200000000000000001";
const DEAD = "anthropic/claude-dead";
const LIVE = "zai/glm-live";

describe("failed turn notice length", () => {
	test("a 100k reason is capped, keeping its head and tail", () => {
		const notice = failedNotice(`HEAD-MARK ${"x".repeat(100_000)} TAIL-MARK`);
		expect(notice.length).toBeLessThan(2_300);
		expect(notice).toStartWith("[turn failed] HEAD-MARK ");
		expect(notice).toEndWith(" TAIL-MARK — 다시 보내 주세요");
	});

	test("a secret straddling a cut edge does not leak", () => {
		const secret = `xoxb-TEST-0${"Q7".repeat(30)}`;
		// One copy across the end of the head window, one across the start of the tail window.
		const reason = `${"h".repeat(970)} ${secret} ${"m".repeat(100_000)} ${secret} ${"t".repeat(960)}`;
		const notice = failedNotice(reason);
		expect(notice).not.toContain("Q7Q7");
		expect(notice).not.toContain("xoxb-");
		expect(notice.length).toBeLessThan(2_300);
	});

	test("the failure kind is judged on the whole reason, not the capped one", () => {
		const notice = failedNotice(`${"x".repeat(50_000)} 401 invalid api key ${"y".repeat(50_000)}`);
		expect(notice).toEndWith(" — 봇 계정 인증 문제입니다. 다시 보내도 같습니다 — 오너가 로그인·키를 확인해야 합니다");
		const viaRaw = failedNotice("omp_exited code=1", undefined, undefined, `${"x".repeat(50_000)} 401 invalid api key`);
		expect(viaRaw).toStartWith("[turn failed] omp_exited code=1 — 봇 계정 인증 문제입니다.");
	});

	test("a kind named only in the cut-out middle is still read from the notice", () => {
		const fill = "lorem ipsum ".repeat(5_000);
		const limit = failedNotice(`${fill}You have hit your usage limit${fill}`);
		expect(limit.length).toBeLessThan(2_600);
		// The gates and the failure counters see only the notice.
		expect(isProviderLimitFailureNotice(limit)).toBe(true);
		// So does the monitor retry decision: an auth failure is not retried.
		const auth = failedNotice(`${fill}401 invalid api key${fill}`);
		expect(
			monitorRetryDelayMs({ error: auth, attempts: 1, baseBackoffs: [1_000], now: 0, timezone: "Asia/Seoul" }),
		).toBeUndefined();
	});

	test("short owner notices and peer notices read as before", () => {
		expect(failedNotice("omp_exited code=137")).toBe("[turn failed] omp_exited code=137 — 다시 보내 주세요");
		expect(failedNotice("x".repeat(100_000), { userId: "1", fromFailureNotice: false })).toBe(
			`{{mention:1}} 응답 실패(${"x".repeat(79)}…) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`,
		);
	});
});

const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-10T00:00:00.000Z" });
const user = (id: string, parentId: string | null): string =>
	JSON.stringify({ type: "message", id, parentId, message: { role: "user", content: "hi" } });
const assistant = (id: string, parentId: string, model: string): string => {
	const [provider, name] = model.split("/");
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		message: { role: "assistant", content: [], provider, model: name },
	});
};

function sessionFile(text: string): { file: string; backups: string } {
	const dir = tempDir("jabbu-heal-append-");
	const file = join(dir, "s.jsonl");
	writeFileSync(file, text);
	return { file, backups: join(dir, "backups") };
}

/** The lines after `before`, parsed; asserts `before` is still the byte prefix of the file. */
function appended(file: string, before: string): unknown[] {
	const after = readFileSync(file, "utf8");
	expect(after.startsWith(before)).toBe(true);
	expect(after).toEndWith("\n");
	return after
		.slice(before.length)
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as unknown);
}

const change = (parentId: string) => ({
	type: "model_change",
	id: expect.stringMatching(/^[0-9a-f]{8}$/),
	parentId,
	timestamp: "2026-12-01T00:00:00.000Z",
	model: LIVE,
	role: "default",
});
const NOW = new Date("2026-12-01T00:00:00.000Z");

describe("healSessionModelFile on a session without model_change", () => {
	test("appends one record under the last entry, keeps every byte before it, and backs the original up", () => {
		const text = `${header}\n${user("e1", null)}\n${assistant("e2", "e1", DEAD)}\n`;
		const { file, backups } = sessionFile(text);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toEqual({ file, from: DEAD, to: LIVE });
		expect(appended(file, text)).toEqual([change("e2")]);
		const [backup] = readdirSync(backups);
		expect(readFileSync(join(backups, backup ?? ""), "utf8")).toBe(text);
		// Healed once: the record now names the model, so a second heal changes nothing.
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toBeUndefined();
	});

	test("a branched session is extended on the branch omp resumes, and `from` comes from that branch", () => {
		const text = `${[
			header,
			user("e1", null),
			assistant("e2", "e1", "old/abandoned"),
			assistant("e3", "e1", DEAD),
		].join("\n")}\n`;
		const { file, backups } = sessionFile(text);
		expect(healSessionModelFile(file, LIVE, backups, NOW)?.from).toBe(DEAD);
		expect(appended(file, text)).toEqual([change("e3")]);
	});

	test("a trailing entry written off the active branch points back at the leaf it recorded", () => {
		const offBranch = JSON.stringify({ type: "custom", id: "late", parentId: "e1", activeLeafId: "e2" });
		const text = `${header}\n${user("e1", null)}\n${assistant("e2", "e1", DEAD)}\n${offBranch}\n`;
		const { file, backups } = sessionFile(text);
		healSessionModelFile(file, LIVE, backups, NOW);
		expect(appended(file, text)).toEqual([change("e2")]);
	});

	test("no assistant message: the previous model is left unnamed", () => {
		const text = `${header}\n${user("e1", null)}\n`;
		const { file, backups } = sessionFile(text);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toEqual({ file, to: LIVE });
		expect(appended(file, text)).toEqual([change("e1")]);
	});

	test.each([
		["a last line without a newline", `${header}\n${user("e1", null)}`],
		["a torn last line", `${header}\n${user("e1", null)}\n{"type":"message","id":"e2","par`],
	])("%s: the record starts on its own line under the last whole entry", (_name, text) => {
		const { file, backups } = sessionFile(text);
		healSessionModelFile(file, LIVE, backups, NOW);
		expect(appended(file, `${text}\n`)).toEqual([change("e1")]);
	});

	test.each([
		["only a session header", `${header}\n`],
		["a last assistant message already naming the model", `${header}\n${assistant("e1", "s", LIVE)}\n`],
	])("%s: nothing is written", (_name, text) => {
		const { file, backups } = sessionFile(text);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toBeUndefined();
		expect(readFileSync(file, "utf8")).toBe(text);
		expect(existsSync(backups)).toBe(false);
	});
});

/**
 * The model omp 18.22.1 restores a session with (`session-context.ts` `buildSessionContext` and
 * `getRestorableSessionModels`): on the branch of the last entry, each role's last `model_change`; without a default
 * one, the last assistant message's model. The last change's role goes first unless it is `default` or `fallback`.
 */
function restoredModel(file: string): string | undefined {
	type Entry = {
		type: string;
		id: string;
		parentId: string | null;
		model?: string;
		role?: string;
		message?: { role: string; provider: string; model: string };
	};
	const entries = readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Entry)
		.filter((entry) => entry.type !== "session");
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const path: Entry[] = [];
	for (let at = entries.at(-1); at !== undefined; at = byId.get(at.parentId ?? "")) path.unshift(at);
	const models: Record<string, string> = {};
	let explicit = false;
	let lastRole = "default";
	for (const { type, model, role = "default", message } of path) {
		if (type === "model_change" && model !== undefined) {
			models[role] = model;
			lastRole = role;
			explicit ||= role === "default";
		} else if (message?.role === "assistant" && !explicit) models.default = `${message.provider}/${message.model}`;
	}
	return lastRole === "fallback" ? models.default : (models[lastRole] ?? models.default);
}

const modelChange = (id: string, parentId: string, model: string, role: string): string =>
	JSON.stringify({ type: "model_change", id, parentId, timestamp: "2026-11-10T00:00:01.000Z", model, role });

describe("healSessionModelFile on a session without a default model_change", () => {
	const HOP = "openai/gpt-hop";

	test("only fallback records: one default record is appended and omp restores the live model", () => {
		const text = `${[
			header,
			user("e1", null),
			modelChange("e2", "e1", HOP, "fallback"),
			assistant("e3", "e2", DEAD),
		].join("\n")}\n`;
		const { file, backups } = sessionFile(text);
		expect(restoredModel(file)).toBe(DEAD);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toEqual({ file, from: DEAD, to: LIVE });
		expect(appended(file, text)).toEqual([change("e3")]);
		expect(restoredModel(file)).toBe(LIVE);
		const [backup] = readdirSync(backups);
		expect(readFileSync(join(backups, backup ?? ""), "utf8")).toBe(text);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toBeUndefined();
	});

	test("the fallback record is the last entry and names the live model: the dead model is still replaced", () => {
		const text = `${[
			header,
			user("e1", null),
			assistant("e2", "e1", DEAD),
			modelChange("e3", "e2", HOP, "temporary"),
			modelChange("e4", "e3", LIVE, "fallback"),
		].join("\n")}\n`;
		const { file, backups } = sessionFile(text);
		expect(restoredModel(file)).toBe(DEAD);
		expect(healSessionModelFile(file, LIVE, backups, NOW)?.from).toBe(DEAD);
		expect(appended(file, text)).toEqual([change("e4")]);
		expect(restoredModel(file)).toBe(LIVE);
	});

	test("the model omp would restore already is the live one: nothing is written", () => {
		const text = `${[
			header,
			user("e1", null),
			modelChange("e2", "e1", DEAD, "fallback"),
			assistant("e3", "e2", LIVE),
		].join("\n")}\n`;
		const { file, backups } = sessionFile(text);
		expect(restoredModel(file)).toBe(LIVE);
		expect(healSessionModelFile(file, LIVE, backups, NOW)).toBeUndefined();
		expect(readFileSync(file, "utf8")).toBe(text);
		expect(existsSync(backups)).toBe(false);
	});
});

/** omp's restore: the default `model_change`, else the last assistant message's model, must be one it still has. */
class RestoreDriver extends FakeOmpDriver {
	constructor(
		options: FakeOmpDriverOptions,
		private readonly file: string,
		private readonly failure: string | undefined,
	) {
		super(options);
	}

	#restore(): void {
		if (this.failure !== undefined) throw new OmpDriverError("rpc_error", this.failure);
		let explicit: string | undefined;
		let inferred: string | undefined;
		for (const line of readFileSync(this.file, "utf8").split("\n")) {
			if (line === "") continue;
			const record = JSON.parse(line) as {
				type: string;
				model?: string;
				message?: { role: string; provider: string; model: string };
			};
			if (record.type === "model_change") explicit = record.model;
			else if (record.message?.role === "assistant") inferred = `${record.message.provider}/${record.message.model}`;
		}
		const model = explicit ?? inferred;
		if (model !== LIVE) throw new OmpDriverError("rpc_error", `Could not restore model ${model}`);
	}

	override async openSession(): Promise<OmpOpenResult> {
		this.#restore();
		return super.openSession();
	}
}

describe("mailbox recovery of a session without model_change", () => {
	const open: Array<{ router: OriginRouter; store: Store }> = [];
	afterEach(async () => {
		for (const { router, store } of open.splice(0)) {
			await router.close();
			store.close();
		}
	});

	async function send(failure?: string) {
		const dir = tempDir("jabbu-heal-route-");
		const clock = new FakeClock();
		const store = openBotStore(join(dir, "jabbu.db"), clock);
		const sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sessionDir, { recursive: true });
		const file = join(sessionDir, "2026-11-10T00-00-00-000Z_s1.jsonl");
		const text = `${header}\n${user("e1", null)}\n${assistant("e2", "e1", DEAD)}\n`;
		writeFileSync(file, text);
		const lines: string[] = [];
		const warnings: string[] = [];
		const drivers: RestoreDriver[] = [];
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			sessionBackupsRoot: join(dir, "backups"),
			defaultModel: LIVE,
			statusProvider: async () => "ok",
			onTurnWarning: (info) => warnings.push(info.text),
			driverFactory: () => {
				const driver = new RestoreDriver({ holdTurns: true, models: [LIVE] }, file, failure);
				drivers.push(driver);
				return driver;
			},
		});
		open.push({ router, store });
		await router.route({
			platformMessageId: "m1",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "다시 가자",
			threadRef: "m1",
		});
		return { dir, file, text, store, drivers, warnings, lines };
	}

	test("the model failure appends the default model and the same message gets its turn", async () => {
		const { file, text, store, drivers, warnings } = await send();
		expect(appended(file, text)).toEqual([expect.objectContaining({ parentId: "e2", model: LIVE })]);
		expect(drivers).toHaveLength(2);
		expect(drivers[1]?.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
		expect(store.getInbound("m1")?.state).toBe("dispatched");
		expect(warnings).toEqual([expect.stringContaining(`${DEAD}이(가) 없어져 ${LIVE}`)]);
	});

	test("a failure that is not about the model leaves the session file alone", async () => {
		const { dir, file, text } = await send("switch_session failed: disk on fire");
		expect(readFileSync(file, "utf8")).toBe(text);
		expect(existsSync(join(dir, "backups"))).toBe(false);
	});

	test("with no known previous model the notice does not invent one", async () => {
		const dir = tempDir("jabbu-heal-unnamed-");
		const store = openBotStore(join(dir, "jabbu.db"), new FakeClock());
		const sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		store.ensureOrigin(ORIGIN, sessionDir);
		const file = join(dir, "s.jsonl");
		writeFileSync(file, `${header}\n${user("e1", null)}\n`);
		const lines: string[] = [];
		const warnings: string[] = [];
		const healed = await healSessionFileFor(
			{
				store,
				originKey: ORIGIN,
				defaultModel: LIVE,
				sessionBackupsRoot: join(dir, "backups"),
				log: createLogger({ sink: (line) => lines.push(line), clock: new FakeClock(), redact }),
				onTurnWarning: (info) => warnings.push(info.text),
			},
			"t",
			file,
		);
		store.close();
		expect(healed).toEqual({ file, to: LIVE });
		expect(warnings).toEqual([`🩹 세션에 모델 기록이 없어 ${LIVE}(으)로 정해 두었습니다.`]);
		expect(lines.find((line) => line.includes("model_file_healed"))).not.toContain("from=");
	});
});
