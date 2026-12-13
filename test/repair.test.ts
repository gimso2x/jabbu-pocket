import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { type InboundRecord, parseCommand } from "../src/core/types";
import { REPAIR_BUSY_TEXT, REPAIR_START_TEXT, RepairService } from "../src/dispatch/repair";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { RunProcessOptions } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000001";
const clock = { now: () => 1_000_000 };

let dir: string;
let store: Store;
let router: OriginRouter;
let service: RepairService;
let drivers: FakeOmpDriver[];
let captured: { cmd: string[]; opts: RunProcessOptions } | undefined;
let gate: PromiseWithResolvers<void>;
let posts: Array<{ originKey: string; threadRef: string; opRef: string; text: string }>;
let counter = 0;

function replyIn(threadRef: string): string {
	return store
		.listDeliveries({ originKey: ORIGIN })
		.filter((d) => d.threadRef === threadRef)
		.map((d) => d.body)
		.join("\n");
}

async function send(text: string): Promise<string> {
	const record: InboundRecord = {
		platformMessageId: `m${++counter}`,
		originKey: ORIGIN,
		ownerVerified: true,
		text,
		threadRef: `t-${text}`,
	};
	await router.route(record);
	return replyIn(record.threadRef);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-repair-"));
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	drivers = [];
	captured = undefined;
	posts = [];
	gate = Promise.withResolvers<void>();
	const sessionStore = new FakeSessionStore();
	service = new RepairService({
		homeDir: dir,
		ompBin: "omp-test",
		ompProfile: "bot-profile",
		model: "test/model",
		systemPromptAppendix: "floors",
		statusText: () => "STATUS: main busy 40분 · token xoxb-TEST-0",
		post: (input) => {
			posts.push(input);
			store.recordAnswer({
				originKey: input.originKey,
				threadRef: input.threadRef,
				opRef: input.opRef,
				parts: [input.text],
			});
		},
		inheritedEnv: { HOME: "/auth/home", OMP_PROFILE: "wrong-profile", PATH: process.env.PATH },
		run: async (cmd, opts) => {
			captured = { cmd, opts };
			await gate.promise;
			return { code: 0, stdout: "HEALTHY\n관찰: 대기 상태다.", timedOut: false };
		},
		now: () => clock.now(),
		log: createLogger({ sink: () => undefined, clock, redact }),
	});
	router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot: join(dir, "sessions"),
		log: createLogger({ sink: () => undefined, clock, redact }),
		statusProvider: () => "status",
		repairProvider: (origin, thread, focus, opRef) => service.request(origin, thread, focus, opRef),
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessionStore });
			drivers.push(driver);
			return driver;
		},
	});
});

afterEach(async () => {
	gate.resolve();
	service.stop();
	await service.idle();
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("!repair parses with and without a focus, as text or the slash form", () => {
	expect(parseCommand("!repair")).toEqual({ kind: "repair", arg: "" });
	expect(parseCommand(" /repair-jabbu ")).toEqual({ kind: "repair", arg: "" });
	expect(parseCommand("!repair 모델이 안 됨")).toEqual({ kind: "repair", arg: "모델이 안 됨" });
	expect(parseCommand("!repairx")).toBeUndefined();
	expect(parseCommand("앞말 !repair")).toBeUndefined();
});

describe("!repair diagnosis", () => {
	test("runs one isolated stock OMP session with the bot auth route and posts the report to the original thread", async () => {
		const start = await send("!repair 모델 확인");
		expect(start).toContain(REPAIR_START_TEXT);
		if (captured === undefined) throw new Error("no repair run");
		const { cmd, opts } = captured;
		// 격리: 새 세션·격리 overlay·발견(확장/스킬/규칙/컨텍스트) 배제·읽기 전용 도구. cwd는 작업 트리가 아닌 임시 디렉터리다.
		expect(cmd.slice(0, 3)).toEqual(["omp-test", "-p", "--no-session"]);
		expect(cmd[3]).toBe("--config");
		expect(cmd.slice(5, 9)).toEqual(["--no-extensions", "--no-skills", "--no-rules", "--no-context-files"]);
		expect(cmd).toContain("--tools");
		expect(cmd[cmd.indexOf("--tools") + 1]).toBe("read,grep,glob");
		expect(cmd.at(-2)).toBe("--");
		expect(opts.cwd).toBeString();
		expect(opts.cwd?.startsWith(join(dir, "repair", "run-"))).toBe(true);
		expect(opts.cwd).not.toContain(process.cwd());
		expect(statSync(opts.cwd ?? "").isDirectory()).toBe(true);
		// 원본 인증 경로: 봇의 HOME을 그대로 물려받고 프로필만 봇 설정으로 고정한다(진단용 새 홈 없음).
		expect(opts.env?.HOME).toBe("/auth/home");
		expect(opts.env?.OMP_PROFILE).toBe("bot-profile");
		// 관찰 글은 마스킹해 넣고, 오너 초점·답 형식을 프롬프트에 담는다.
		const task = cmd.at(-1) ?? "";
		expect(task).toContain("STATUS: main busy 40분");
		expect(task).not.toContain("xoxb-TEST-0");
		expect(task).toContain("## 오너가 적은 초점\n모델 확인");
		expect(task).toContain("HEALTHY");
		// 같은 대화방에 하나만: 돌고 있는 동안 두 번째 요청은 시작하지 않는다.
		expect(await service.request(ORIGIN, "t-second", "", "repair:second")).toBe(REPAIR_BUSY_TEXT);
		gate.resolve();
		await service.idle();
		// 결과는 원래 스레드로, 시작 안내 뒤에 이어진다. 메인 세션 드라이버는 열리지 않았고 임시 디렉터리는 지워졌다.
		const answer = replyIn("t-!repair 모델 확인");
		expect(answer).toContain("🩺 격리 진단 결과");
		expect(answer).toContain("HEALTHY");
		expect(posts).toHaveLength(1);
		expect(posts[0]?.threadRef).toBe("t-!repair 모델 확인");
		expect(posts[0]?.opRef.startsWith("repair:")).toBe(true);
		expect(drivers).toHaveLength(0);
		expect(() => statSync(opts.cwd ?? "")).toThrow();
	});
});
