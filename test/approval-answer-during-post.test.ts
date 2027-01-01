import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, approvalActionId } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, GUILD, hasButtons, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

// An owner answer that lands while the broker is still putting an approval card up, in a call that then fails: it stands
// once the canonical card has its buttons (only the mirror was lost), and grants nothing when that card never got them.
const ESC = "700000000000000055";
const THREAD = "700000000000000077";

const refused = () => new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001);

/** Runs the owner's answer inside the call that fails, so no test waits on timing. */
class FailingTransport extends FakeDiscordTransport {
	duringMirrorPost: (() => void) | undefined;
	duringButtons: ((ts: string) => void) | undefined;

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		if (this.duringMirrorPost !== undefined && args.messageReference !== undefined && hasButtons(args.components)) {
			this.duringMirrorPost();
			throw refused();
		}
		return super.createMessage(args);
	}

	override async editMessage(args: EditMessageArgs): Promise<void> {
		if (this.duringButtons !== undefined && hasButtons(args.components)) {
			this.duringButtons(args.messageId);
			throw refused();
		}
		return super.editMessage(args);
	}
}

describe("an owner answer while the approval card is still going up", () => {
	let dir: string;
	let store: Store;
	let transport: FailingTransport;
	let broker: ApprovalBroker;
	const origin = { originKey: `discord/ch/${CHANNEL}/t/${THREAD}`, channel: CHANNEL, threadTs: THREAD };

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-late-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		transport = new FailingTransport();
		transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			escalationChannel: { discord: ESC },
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => 2_000 },
			timers: new ManualTimers(),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const click = (decision: "approve" | "deny", ts: string) =>
		broker.handleAction({ actionId: approvalActionId(decision, ESC, ts), userId: OWNER });

	test("the canonical buttons are up and the mirror post fails: an approval in between is approved", async () => {
		let clicked: boolean | undefined;
		transport.duringMirrorPost = () => {
			const card = transport.calls.find((call) => call.method === "createMessage" && call.channelId === ESC);
			clicked = card?.method === "createMessage" && click("approve", card.id);
		};
		expect(await broker.ask(CHANNEL, "force push main", { origin })).toBe("approved");
		expect(clicked).toBe(true);
	});

	test("the canonical buttons never attach: a click in between grants nothing", async () => {
		let clicked: boolean | undefined;
		transport.duringButtons = (ts) => {
			clicked = click("approve", ts);
		};
		expect(await broker.ask(CHANNEL, "force push main", { origin })).toBe("denied");
		expect(clicked).toBe(true);
	});

	test("the canonical buttons never attach: a reply in between grants nothing", async () => {
		let kind: string | undefined;
		transport.duringButtons = (ts) => {
			kind = broker.handleCardReply({ approvalId: `${ESC}:${ts}`, ts: "900000000000000101", text: "그렇게 해" })?.kind;
		};
		expect(await broker.ask(CHANNEL, "force push main", { origin })).toBe("denied");
		expect(kind).toBe("settled");
	});
});
