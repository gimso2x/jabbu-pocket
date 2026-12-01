import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import { DiscordCallError, type DiscordTransport, type EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;
let lines: string[];
let now = 1_000;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-approval-r34-f7-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	lines = [];
	now = 1_000;
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

class ManualTimers implements ApprovalTimers {
	readonly callbacks = new Map<number, () => void>();
	#next = 1;
	set(fn: () => void): unknown {
		const id = this.#next++;
		this.callbacks.set(id, fn);
		return id;
	}
	clear(handle: unknown): void {
		this.callbacks.delete(handle as number);
	}
}

function makeBroker(transport: DiscordTransport): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({
			sink: (line) => {
				lines.push(line);
			},
			clock: { now: () => 0 },
			redact,
		}),
		store: store as unknown as ApprovalStore,
		clock: { now: () => now },
		timers: new ManualTimers(),
	});
}

function seed(ts: string): void {
	store.createApproval({
		approvalId: `${OWNER_DM}:${ts}`,
		channel: OWNER_DM,
		messageTs: ts,
		summary: "force push main",
		createdAt: 1_000,
		expiresAt: 2_000,
	});
}

function editsTo(transport: FakeDiscordTransport, ts: string): number {
	return transport.calls.filter((call) => call.method === "editMessage" && call.messageId === ts).length;
}

const fail = (): DiscordCallError => new DiscordCallError("definitive", "discord_http_500:500", 500, 0);

describe("r34 F7: a failed expiry rewrite is retried on later sweeps", () => {
	test("the next sweep rewrites the card once the platform answers", async () => {
		const transport = new FakeDiscordTransport();
		const broker = makeBroker(transport);
		seed("900000000000000001");
		now = 5_000;
		transport.failNext.editMessage = [fail()];
		expect(await broker.expireStale()).toBe(1);
		expect(editsTo(transport, "900000000000000001")).toBe(1);
		expect(await broker.expireStale()).toBe(0);
		const edits = transport.calls.filter(
			(call): call is { method: "editMessage" } & EditMessageArgs =>
				call.method === "editMessage" && call.messageId === "900000000000000001",
		);
		expect(edits).toHaveLength(2);
		expect(edits[1]?.content).toContain("시간 초과: 거부로 처리됨");
		expect(await broker.expireStale()).toBe(0);
		expect(editsTo(transport, "900000000000000001")).toBe(2);
	});

	test("a card that keeps failing is dropped after ten retries", async () => {
		const transport = new FakeDiscordTransport();
		const broker = makeBroker(transport);
		seed("900000000000000002");
		now = 5_000;
		transport.failNext.editMessage = Array.from({ length: 11 }, fail);
		for (let i = 0; i < 13; i++) await broker.expireStale();
		expect(editsTo(transport, "900000000000000002")).toBe(11);
		expect(lines.filter((line) => line.includes("approval_expire_retry_dropped"))).toHaveLength(1);
	});
});
