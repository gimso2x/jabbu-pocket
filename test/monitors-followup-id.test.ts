import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
const OTHER_THREAD = "333333333333333333"; // gitleaks:allow (fake snowflake)
const T0 = 1_800_000_000_000;

describe("inject --followup-id only closes its own wait row", () => {
	const ORIGIN = `discord/ch/${CHANNEL}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;

	let home: TestHome;
	let clock: { t: number; now(): number };
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;

	beforeEach(async () => {
		home = makeHome("jabbu-followup-inject-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "[waiting] 작업" });
		transport.setChannel({ id: OTHER_THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "[done] 다른 작업" });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sweepMs: 3_600_000,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	type Answer = { ok: boolean; id?: number; error?: string };
	const ipc = (request: Record<string, unknown>): Promise<Answer> =>
		callDaemon(daemon.socketPath, request, 10_000) as Promise<Answer>;
	const arm = async (extra: Record<string, unknown> = {}): Promise<number> => {
		const answer = await ipc({ op: "followup_arm", origin: ORIGIN, thread: THREAD, label: "빌드", ...extra });
		expect(answer.ok).toBe(true);
		return answer.id as number;
	};
	const inject = (followupId: number, thread: string | undefined): Promise<Answer> =>
		ipc({ op: "inject", origin: ORIGIN, thread, asOwner: true, text: "[자동 후속] 끝", followupId });
	const markers = (): number => transport.posts((text) => text.startsWith("🧪 inject")).length;
	const open = (): number => daemon.store.followups.openCount(THREAD_REF);

	test("a timer id is refused before anything is posted, and the timer stays listed", async () => {
		const id = await arm({ in: "10m", text: "점검해" });
		const answer = await inject(id, THREAD);
		expect(answer.ok).toBe(false);
		expect(answer.error).toContain(`followup disarm ${id}`);
		expect(markers()).toBe(0);
		expect(daemon.store.followups.timers.open().map((row) => row.id)).toEqual([id]);
		expect(daemon.store.followups.close(id, "injected", clock.t)).toBeUndefined();
		expect(open()).toBe(1);
	});

	test("another thread's wait id, or no thread at all, is refused and the row stays open", async () => {
		const id = await arm();
		for (const thread of [OTHER_THREAD, undefined]) {
			const answer = await inject(id, thread);
			expect(answer.ok).toBe(false);
			expect(answer.error).toContain(`--thread ${THREAD}`);
		}
		expect(markers()).toBe(0);
		expect(open()).toBe(1);
	});

	test("the matching wait id closes; a closed or unknown id still delivers", async () => {
		const id = await arm();
		expect((await inject(id, THREAD)).ok).toBe(true);
		expect(open()).toBe(0);
		expect((await inject(id, OTHER_THREAD)).ok).toBe(true);
		expect((await inject(999, THREAD)).ok).toBe(true);
		expect(markers()).toBe(3);
	});
});
