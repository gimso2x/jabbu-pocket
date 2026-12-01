// R34 F2: a choice card's ledger deadline must be measured from when the card actually went up. Before
// the fix `choose()` captured `now` before the post while the in-memory timer started after it, so a slow
// post let the sweeper expire a still-open dialog. The test's fake post advances the clock by 60 s.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, DiscordTransport } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;
/** The fake clock; the slow post advances it, so the broker reads post-return time after the post. */
let now = 1_000;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f2-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	now = 1_000;
});

afterEach(() => {
	store.close();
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

/** A post that takes 60 s of clock time: the clock reads 61_000 when it resolves. */
class SlowPostTransport extends FakeDiscordTransport {
	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		now = 61_000;
		return super.createMessage(args);
	}
}

function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		store: store as unknown as ApprovalStore,
		clock: { now: () => now },
		timers,
		timeoutMs: 30_000,
	});
}

describe("r34 F2: choice ledger deadline starts at the post", () => {
	test("a 60 s post: the row is created at post-return time with the full timeout + grace", async () => {
		const transport = new SlowPostTransport();
		const broker = makeBroker(transport, new ManualTimers());
		const handle = await broker.choose(
			{ originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM },
			{ text: "❓ 어느 쪽?", buttons: ["A", "B"], fallback: "A" },
		);
		const card = transport.calls.find((call) => call.method === "createMessage");
		if (card === undefined || !("id" in card)) throw new Error("no card posted");
		// `getApproval` does not expose the timestamps, so read the row directly.
		const db = new Database(join(dir, "jabbu.db"), { readonly: true });
		const row = db
			.query("SELECT created_at, expires_at FROM approvals WHERE approval_id = ?")
			.get(`${OWNER_DM}:${card.id}`) as { created_at: number; expires_at: number } | null;
		db.close();
		expect(row).toEqual({ created_at: 61_000, expires_at: 61_000 + 30_000 + 60_000 });
		await handle.close("닫힘");
	});
});
