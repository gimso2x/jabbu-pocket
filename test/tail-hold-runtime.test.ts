import { afterEach, expect, jest, test } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { agyRuntime } from "../src/daemon/agy-runtime";
import { ompRuntime } from "../src/daemon/omp-runtime";
import type { BotDriverFactoryDeps, CreateOriginDriverInput } from "../src/daemon/runtime-types";
import { createLogger } from "../src/log";
import type { AgyAccountPool } from "../src/omp/agy-account-pool";
import type { OmpSessionDriver } from "../src/omp/driver";
import { TAIL_POLL_MS, TAIL_WAIT_MS } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

// 모니터만 15분에 닫는다는 구분이 두 runtime의 실제 드라이버까지 닿는지 본다. omp는 답을 낸 뒤에도 일이 남았다고 답하는
// 작은 프로그램이고, 15분은 가짜 타이머로 보낸다.
const tempDirs: string[] = [];
let driver: OmpSessionDriver | undefined;

afterEach(async () => {
	jest.useRealTimers();
	await driver?.stop();
	driver = undefined;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FAKE_OMP = `
const say = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
if (process.argv.includes("--version")) { console.log("omp/999.0.0"); process.exit(0); }
say({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });
const state = { sessionId: "s", isStreaming: false, isCompacting: false, isSettled: false, hasPendingAsyncWork: true,
	queuedMessageCount: 0, messageCount: 1, model: { provider: "example", id: "model" }, thinkingLevel: "medium" };
const data = { negotiate_protocol: { protocolVersion: 2 }, set_host_tools: { toolNames: [] }, get_state: state,
	get_last_assistant_text: { text: "the answer" }, open_session: { cancelled: false, resumed: false, sessionId: "s" },
	get_entries: { entries: [], leafId: null } };
for await (const line of console) {
	const { id, type } = JSON.parse(line);
	if (id === undefined) continue;
	say({ type: "response", id, command: type, success: true, data: data[type] ?? {} });
	if (type === "prompt") say({ type: "prompt_result", id, agentInvoked: true, status: "completed", sessionSettled: false });
}
`;

const CHAT = "discord/dm/200000000000000001";
const MONITOR = monitorOrigin("m1");

test.each([
	["omp", CHAT, "tail_wait_pending"],
	["omp", MONITOR, "tail_wait_timeout"],
	["agy fallback", CHAT, "tail_wait_pending"],
	["agy fallback", MONITOR, "tail_wait_timeout"],
])(
	"AC-A3: %s child of %s, work left after 15 silent minutes: %s",
	async (runtime, origin, verdict) => {
		const root = trackedTempDir(tempDirs, "jabbu-tail-hold-");
		const script = join(root, "omp.ts");
		const ompExecutable = join(root, "omp");
		writeFileSync(script, FAKE_OMP);
		writeFileSync(ompExecutable, `#!/bin/sh\nexec ${process.execPath} ${script} "$@"\n`);
		chmodSync(ompExecutable, 0o755);

		const waiting = Promise.withResolvers<void>();
		const judged = Promise.withResolvers<string>();
		const stateRead = Promise.withResolvers<void>();
		let polling = false;
		const clock = {
			// The wait stamps an answered `get_state` with the time: the one signal that the poll's answer is in.
			now: () => {
				if (polling) stateRead.resolve();
				return 1_000_000;
			},
		};
		const log = createLogger({
			sink: (line) => {
				if (line.includes("event=tail_wait_start ")) waiting.resolve();
				const end = /event=(tail_wait_(?:pending|timeout)) /.exec(line)?.[1];
				if (end !== undefined) judged.resolve(end);
			},
			clock: { now: () => 0 },
			redact,
		});
		const agy = runtime !== "omp";
		const input = {
			origin,
			sessionDir: join(root, "session"),
			systemPrompt: "TEST system prompt",
			unattended: origin === MONITOR,
			config: {
				agent: agy ? "agy" : "omp",
				agyExecutable: "/bin/true",
				agyAccounts: { dir: join(root, "accounts"), fallbackModel: "example/model" },
				ompExecutable,
				homeDir: root,
				timezone: "Asia/Seoul",
			},
			deps: {
				agyPool: { selectAvailable: () => null, soonestReset: () => undefined } as unknown as AgyAccountPool,
				ompModel: {},
				cwdFor: () => root,
				rotationContextFor: () => null,
				hostToolsFor: () => [],
				botRpcEnv: () => ({ env: {} }),
				clock,
				log,
			} as Partial<BotDriverFactoryDeps>,
		} as CreateOriginDriverInput;
		driver = (agy ? agyRuntime : ompRuntime).createDriver(input);
		await driver.start();
		await driver.openSession();
		jest.useFakeTimers();
		await driver.prompt("go");
		await waiting.promise;
		polling = true;
		jest.advanceTimersByTime(TAIL_POLL_MS);
		await stateRead.promise;
		jest.advanceTimersByTime(TAIL_WAIT_MS - TAIL_POLL_MS);
		expect(await judged.promise).toBe(verdict);
	},
	30_000,
);
