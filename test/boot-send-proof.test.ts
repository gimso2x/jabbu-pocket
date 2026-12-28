import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { type BootSendEvidence, proveBootSend } from "../src/core/mailbox-boot-proof";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { sweepUncertainRows } from "../src/core/tool-free-sweep";
import { recoverDispatched } from "../src/daemon/recovery";
import { uncertainCount } from "../src/lanes/send-fence";
import { createLogger, type Logger } from "../src/log";
import type { OmpEntry } from "../src/omp/driver";
import type { SessionLeaseCheck } from "../src/omp/session-lease";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { noticeEntry } from "./helpers/skill-entries";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const user = (id: string, text: string): OmpEntry => ({
	id,
	type: "message",
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (id: string, text: string): OmpEntry => ({
	id,
	type: "message",
	message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
});
/** What omp writes for a `/skill:<name> <args>` prompt: no user message, the sent text in `details.prompt`. */
const skillPrompt = (id: string, prompt: string): OmpEntry => ({
	id,
	type: "custom_message",
	customType: "skill-prompt",
	attribution: "user",
	content: "[IMPORTANT: User invoked the skill]",
	details: { name: "deploy", prompt },
});
const HEAD: OmpEntry[] = [
	{ id: "e1", parentId: null, type: "model_change" },
	{ id: "e2", parentId: "e1", type: "thinking_level_change" },
];
const FREE: SessionLeaseCheck = { status: "free" };

function row(over: Partial<InboundRow> = {}): InboundRow {
	return {
		platformMessageId: "m1",
		originKey: "discord/dm/1",
		epoch: 1,
		textRef: "배포해 줘",
		state: "sending",
		createdAt: 0,
		dispatchedAt: null,
		opRef: null,
		entryCursor: "e2",
		threadRef: "1:m1",
		peerUserId: null,
		uncertainReason: null,
		uncertainAt: null,
		injected: false,
		...over,
	};
}

const evidence = (over: Partial<BootSendEvidence> = {}): BootSendEvidence => ({
	entries: [],
	lease: FREE,
	sharedCursor: false,
	...over,
});

describe("proveBootSend", () => {
	test("reached: the first user entry after the cursor is the row's prompt, with or without context blocks", () => {
		expect(proveBootSend(row(), evidence({ entries: [user("e3", "배포해 줘")], lease: undefined })).verdict).toBe(
			"reached",
		);
		const blocks = "[inject 대상] x\n\n[현재 요청]\n배포해 줘";
		expect(proveBootSend(row(), evidence({ entries: [user("e3", blocks)], lease: undefined })).verdict).toBe("reached");
		const withNoise: OmpEntry[] = [{ id: "e3", type: "model_change" }, user("e4", "배포해 줘")];
		expect(proveBootSend(row(), evidence({ entries: withNoise, lease: undefined })).verdict).toBe("reached");
	});

	test("reached needs no lease; a /followup row matches the argument omp received", () => {
		const followup = row({ textRef: "!followup 이어서 해 줘" });
		expect(proveBootSend(followup, evidence({ entries: [user("e3", "이어서 해 줘")], lease: undefined })).verdict).toBe(
			"reached",
		);
	});

	test("a user entry of another text, or one behind a model message (a steer into a running turn), is unknown", () => {
		expect(proveBootSend(row(), evidence({ entries: [user("e3", "다른 글")] }))).toEqual({
			verdict: "unknown",
			reason: "other_user_entry",
		});
		const steered = [assistant("e3", "작업 중"), user("e4", "배포해 줘")];
		expect(proveBootSend(row(), evidence({ entries: steered }))).toEqual({
			verdict: "unknown",
			reason: "mid_turn_entry",
		});
	});

	test("not_reached: nothing but non-message entries after the cursor, lease free, no earlier park or resend", () => {
		expect(proveBootSend(row(), evidence()).verdict).toBe("not_reached");
		expect(proveBootSend(row(), evidence({ entries: [{ id: "e3", type: "model_change" }] })).verdict).toBe(
			"not_reached",
		);
	});

	test.each([
		["no cursor", row({ entryCursor: null }), evidence(), "no_cursor"],
		["empty cursor", row({ entryCursor: "" }), evidence(), "no_cursor"],
		["shared cursor", row(), evidence({ sharedCursor: true }), "shared_cursor"],
		["unreadable file or cursor not in it", row(), evidence({ entries: undefined }), "session_unreadable"],
		["lease not asked", row(), evidence({ lease: undefined }), "lease_not_checked"],
		["lease held", row(), evidence({ lease: { status: "held" } }), "lease_held"],
		["lease unknown", row(), evidence({ lease: { status: "unknown", detail: "bad_json" } }), "lease_unknown"],
		["lease timed out", row(), evidence({ lease: { status: "timed_out" } }), "lease_timed_out"],
		[
			"lease free only because omp lacks the subcommand",
			row(),
			evidence({ lease: { status: "free", detail: "unsupported_subcommand" } }),
			"lease_unprobed",
		],
		[
			"an owner retry or earlier resend spent the one resend",
			row({ uncertainReason: "boot_resend" }),
			evidence(),
			"already_resent",
		],
		[
			"an assistant message but no prompt of the row",
			row(),
			evidence({ entries: [assistant("e3", "혼자 한 말")] }),
			"not_reached",
		],
	] as const)("%s", (_name, input, given, reason) => {
		const proof = proveBootSend(input, given);
		if (reason === "not_reached") expect(proof.verdict).toBe("not_reached");
		else expect(proof).toEqual({ verdict: "unknown", reason });
	});

	test("a /skill: prompt omp recorded as a user-attributed custom entry is this row's (I1: never sent twice)", () => {
		const input = row({ textRef: "/skill:deploy 운영 " });
		const entries = [skillPrompt("e3", "/skill:deploy 운영"), assistant("e4", "배포 끝")];
		expect(proveBootSend(input, evidence({ entries }))).toEqual({
			verdict: "reached",
			reason: "user_entry_found",
		});
		// Another skill call, or one whose request omp did not keep, is some other input: never read as absent.
		const other = { verdict: "unknown", reason: "other_user_entry" };
		expect(proveBootSend(input, evidence({ entries: [skillPrompt("e3", "/skill:deploy 개발")] }))).toMatchObject(other);
		const { details: _dropped, ...bare } = skillPrompt("e3", "");
		expect(proveBootSend(input, evidence({ entries: [bare] }))).toMatchObject(other);
		// Nothing recorded at all still proves the skill call never arrived; an agent notice is no input.
		const notice: OmpEntry = { id: "e3", type: "custom_message", customType: "notice", attribution: "agent" };
		expect(proveBootSend(input, evidence({ entries: [notice] })).verdict).toBe("not_reached");
	});

	test("a notice omp put before the prompt is no owner input: the row's own message behind it is still found", () => {
		const reached = { verdict: "reached", reason: "user_entry_found" } as const;
		for (const customType of ["orchestrate-notice", "workflow-notice", "a-later-notice"]) {
			const entries = [noticeEntry("e3", customType), user("e4", "배포해 줘")];
			expect(proveBootSend(row(), evidence({ entries, lease: undefined }))).toEqual(reached);
		}
		// Another request behind the notice is still another request.
		const other = [noticeEntry("e3", "orchestrate-notice"), user("e4", "다른 글")];
		expect(proveBootSend(row(), evidence({ entries: other }))).toEqual({
			verdict: "unknown",
			reason: "other_user_entry",
		});
	});

	test("an omp command sent as is may run without a user entry: parked, not resent", () => {
		const parked = { verdict: "unknown", reason: "omp_command" };
		expect(proveBootSend(row({ textRef: "/review main" }), evidence())).toMatchObject(parked);
		// A Superstack call goes out behind context blocks as an ordinary prompt, so its absence is still proof.
		expect(proveBootSend(row({ textRef: "/super-plan 설계해 줘" }), evidence()).verdict).toBe("not_reached");
	});

	test("two rows with the same text are bound by cursor: the first row's entry is no evidence for the second", () => {
		const entries = [user("e3", "같은 글"), assistant("e4", "끝"), user("e5", "같은 글")];
		const first = row({ platformMessageId: "a", textRef: "같은 글", entryCursor: "e2" });
		const second = row({ platformMessageId: "b", textRef: "같은 글", entryCursor: "e4" });
		expect(proveBootSend(first, evidence({ entries, lease: undefined })).verdict).toBe("reached");
		// Second row's own file view starts after e4.
		expect(proveBootSend(second, evidence({ entries: entries.slice(2), lease: undefined })).verdict).toBe("reached");
		// The second send never made it: its view after e4 is empty, so e3 does not stand in for it.
		expect(proveBootSend(second, evidence({ entries: [] })).verdict).toBe("not_reached");
	});

	test("reached does not depend on the lease (held or unknown)", () => {
		for (const lease of [{ status: "held" }, { status: "unknown", detail: "bad_json" }] as const) {
			expect(proveBootSend(row(), evidence({ entries: [user("e3", "배포해 줘")], lease }))).toEqual({
				verdict: "reached",
				reason: "user_entry_found",
			});
		}
	});

	test("a tool message before the user entry is unknown; a steer directly after the cursor is reached", () => {
		const toolEntry: OmpEntry = { id: "e3", type: "message", message: { role: "tool", content: [] } };
		expect(proveBootSend(row(), evidence({ entries: [toolEntry, user("e4", "배포해 줘")] }))).toEqual({
			verdict: "unknown",
			reason: "mid_turn_entry",
		});
		expect(proveBootSend(row(), evidence({ entries: [user("e3", "배포해 줘")] }))).toEqual({
			verdict: "reached",
			reason: "user_entry_found",
		});
	});
});

describe("boot recovery of sending rows", () => {
	const tempDir = useTempDirs();
	const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
	const clock = { now: () => 1_700_000_000_000 };

	let dir: string;
	let store: Store;
	let log: Logger;
	let logs: string[];
	let sessionDir: string;
	let sessionFile: string;
	let counter = 0;
	let lease: (() => SessionLeaseCheck) | undefined;
	let leaseCalls: number;
	let drivers: FakeOmpDriver[];
	let sessions: FakeSessionStore;

	beforeEach(() => {
		dir = tempDir("jabbu-boot-send-proof-");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		logs = [];
		log = createLogger({ sink: (line) => logs.push(line), clock, redact });
		sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sessionDir, { recursive: true });
		store.ensureOrigin(ORIGIN, sessionDir);
		sessionFile = join(sessionDir, "boot.jsonl");
		lease = () => FREE;
		leaseCalls = 0;
		drivers = [];
		sessions = new FakeSessionStore();
	});

	afterEach(() => {
		store.close();
	});

	const writeSession = (entries: readonly OmpEntry[], brokenTail?: string): void => {
		const lines = entries.map((entry) => JSON.stringify(entry));
		if (brokenTail !== undefined) lines.push(brokenTail);
		writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
	};

	/** A row the dead process left `sending` with `cursor`. */
	function sendingRow(text: string, cursor: string | null = "e2"): string {
		const id = `b${++counter}`;
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: id,
			textRef: text,
			threadRef: `300000000000000001:${id}`,
		});
		store.claimSending(id, cursor);
		return id;
	}

	const driverFactory = (_origin: string, sd: string): FakeOmpDriver => {
		const driver = new FakeOmpDriver({ sessionDir: sd, store: sessions });
		drivers.push(driver);
		return driver;
	};

	const boot = () =>
		recoverDispatched({
			store,
			driverFactory,
			log,
			homeDir: dir,
			now: () => clock.now(),
			...(lease === undefined
				? {}
				: {
						checkSessionLease: async () => {
							leaseCalls += 1;
							return lease?.() ?? FREE;
						},
					}),
		});

	const prompts = () => drivers.flatMap((driver) => driver.calls.filter((call) => call.startsWith("prompt:")));
	const events = (name: string) =>
		logs.filter((line) => line.includes(`event=${name} `) || line.endsWith(`event=${name}`));

	test("the row's entry is in the file and its turn ended: answered, not uncertain, nothing sent again", async () => {
		const id = sendingRow("배포해 줘");
		const journal = [...HEAD, user("e3", "배포해 줘"), assistant("e4", "배포 끝났습니다")];
		writeSession(journal);
		sessions.open(sessionDir).entries.push(...journal.slice(2));

		const result = await boot();

		expect(result).toMatchObject({ answered: 1, interrupted: 0 });
		expect(store.getInbound(id)?.state).toBe("answered");
		expect(store.listInbound({ state: "uncertain" })).toHaveLength(0);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((delivery) => delivery.body)).toEqual(["배포 끝났습니다"]);
		expect(prompts()).toEqual([]);
		expect(events("boot_send_reached")).toHaveLength(1);
		expect(events("inbound_uncertain")).toHaveLength(0);
	});

	test("a /skill: row whose turn ended is answered from the session, never run again", async () => {
		const id = sendingRow("/skill:deploy 운영");
		const journal = [...HEAD, skillPrompt("e3", "/skill:deploy 운영"), assistant("e4", "배포 끝났습니다")];
		writeSession(journal);
		sessions.open(sessionDir).entries.push(...journal.slice(2));

		expect(await boot()).toMatchObject({ answered: 1, interrupted: 0 });

		expect(store.getInbound(id)?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((delivery) => delivery.body)).toEqual(["배포 끝났습니다"]);
		expect(events("boot_send_resend")).toHaveLength(0);
		expect(prompts()).toEqual([]);
	});

	test("the row's entry is in the file but its turn never ended: the dead-turn notice, still nothing sent again", async () => {
		const id = sendingRow("배포해 줘");
		const journal = [...HEAD, user("e3", "배포해 줘")];
		writeSession(journal);
		sessions.open(sessionDir).entries.push(...journal.slice(2));

		const result = await boot();

		expect(result.interrupted).toBe(1);
		expect(store.getInbound(id)?.state).toBe("failed_notified");
		expect(store.listInbound({ state: "uncertain" })).toHaveLength(0);
		expect(prompts()).toEqual([]);
	});

	test("lease free, file read to its end, no entry after the cursor: back to pending once, recorded, then sent exactly once", async () => {
		const id = sendingRow("배포해 줘");
		writeSession(HEAD);

		await boot();

		expect(store.getInbound(id)).toMatchObject({
			state: "pending",
			uncertainReason: "boot_resend",
			uncertainAt: clock.now(),
		});
		expect(events("boot_send_resend")).toHaveLength(1);
		expect(events("inbound_uncertain")).toHaveLength(0);
		expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(0);
		expect(leaseCalls).toBe(1);

		const mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store,
			clock,
			log,
			statusProvider: () => "ok" as const,
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory,
		});
		await mailbox.resumePending();
		await mailbox.close();
		expect(prompts()).toHaveLength(1);
		expect(prompts()[0]).toContain("배포해 줘");
		expect(store.getInbound(id)?.state).not.toBe("pending");
	});

	test("the resent row cut again while sending: the next boot parks it uncertain with a notice, no second resend", async () => {
		const id = sendingRow("배포해 줘");
		writeSession(HEAD);
		await boot();
		expect(store.getInbound(id)?.state).toBe("pending");

		expect(store.claimSending(id, "e2")).toBeDefined(); // the resend's write-ahead, then the process dies again
		await boot();

		expect(store.getInbound(id)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
		expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(1);
		expect(events("boot_send_resend")).toHaveLength(1);
		expect(events("inbound_uncertain")).toHaveLength(1);
		expect(prompts()).toEqual([]);
	});

	test("a row the owner already retried keeps no automatic resend", async () => {
		const id = sendingRow("배포해 줘");
		store.markUncertain(id, "prompt_timeout");
		store.retryUncertain(id);
		store.claimSending(id, "e2");
		writeSession(HEAD);

		await boot();

		expect(store.getInbound(id)?.state).toBe("uncertain");
		expect(events("boot_send_resend")).toHaveLength(0);
	});

	describe("without proof the row is parked uncertain with its notice, as before", () => {
		const parked = async (id: string): Promise<void> => {
			expect(store.getInbound(id)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
			expect(store.listDeliveries({ originKey: ORIGIN }).map((delivery) => delivery.opRef)).toEqual([
				`uncertain:${id}`,
			]);
			expect(events("boot_send_resend")).toHaveLength(0);
			expect(events("boot_send_reached")).toHaveLength(0);
			expect(prompts()).toEqual([]);
		};

		test("session file unreadable (missing)", async () => {
			const id = sendingRow("배포해 줘");
			await boot();
			await parked(id);
		});

		test("cursor not in the file", async () => {
			const id = sendingRow("배포해 줘", "e99");
			writeSession(HEAD);
			await boot();
			await parked(id);
		});

		test("a cut last line", async () => {
			const id = sendingRow("배포해 줘");
			writeSession(HEAD, '{"id":"e3","type":"mess');
			await boot();
			await parked(id);
		});

		test("no cursor", async () => {
			const id = sendingRow("배포해 줘", null);
			writeSession(HEAD);
			await boot();
			await parked(id);
		});

		test("another user entry after the cursor (a prompt of other text)", async () => {
			const id = sendingRow("배포해 줘");
			writeSession([...HEAD, user("e3", "다른 요청")]);
			await boot();
			await parked(id);
		});

		test.each([
			["held", { status: "held" }],
			["unknown", { status: "unknown", detail: "bad_json" }],
			["timed_out", { status: "timed_out", detail: "timeout" }],
			["free by an omp without the lease command", { status: "free", detail: "unsupported_subcommand" }],
		] as const)("lease %s", async (_name, answer) => {
			const id = sendingRow("배포해 줘");
			writeSession(HEAD);
			lease = () => answer;
			await boot();
			await parked(id);
			expect(leaseCalls).toBe(1);
		});

		test("no lease checker at all", async () => {
			const id = sendingRow("배포해 줘");
			writeSession(HEAD);
			lease = undefined;
			await boot();
			await parked(id);
		});

		test("the lease check throws", async () => {
			const id = sendingRow("배포해 줘");
			writeSession(HEAD);
			lease = () => {
				throw new Error("spawn failed");
			};
			await boot();
			await parked(id);
		});

		test("two sending rows share one cursor: which entry is whose cannot be told, neither is settled", async () => {
			const first = sendingRow("같은 글");
			const second = sendingRow("같은 글");
			writeSession([...HEAD, user("e3", "같은 글")]);
			await boot();
			for (const id of [first, second])
				expect(store.getInbound(id)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
			expect(events("boot_send_reached")).toHaveLength(0);
		});
	});

	test("the same text sent twice: each row binds to the entry after its own cursor", async () => {
		const first = sendingRow("같은 글", "e2");
		const second = sendingRow("같은 글", "e4");
		// The second send's entry (e5) is not in the file yet when only the first has landed.
		writeSession([...HEAD, user("e3", "같은 글"), assistant("e4", "끝")]);
		await boot();
		expect(events("boot_send_reached")).toHaveLength(1);
		expect(events("boot_send_reached")[0]).toContain(`id=${first}`);
		expect(store.getInbound(second)).toMatchObject({ state: "pending", uncertainReason: "boot_resend" });

		// Both landed: both are reached, neither resent.
		const third = sendingRow("같은 글", "e4");
		appendFileSync(sessionFile, `${JSON.stringify(user("e5", "같은 글"))}\n`);
		store.discard(second);
		logs.length = 0;
		await boot();
		expect(events("boot_send_reached")).toHaveLength(1);
		expect(events("boot_send_reached")[0]).toContain(`id=${third}`);
		expect(events("boot_send_resend")).toHaveLength(0);
	});

	test("a session file whose last line has no trailing newline is still read", async () => {
		const id = sendingRow("배포해 줘");
		const journal = [...HEAD, user("e3", "배포해 줘"), assistant("e4", "끝")];
		writeFileSync(sessionFile, journal.map((entry) => JSON.stringify(entry)).join("\n"), "utf8");
		sessions.open(sessionDir).entries.push(...journal.slice(2));

		const result = await boot();

		expect(result.answered).toBe(1);
		expect(store.getInbound(id)?.state).toBe("answered");
		expect(prompts()).toEqual([]);
		expect(events("boot_send_resend")).toHaveLength(0);
	});

	test("a cut last line without a trailing newline parks the row uncertain", async () => {
		const id = sendingRow("배포해 줘");
		writeFileSync(
			sessionFile,
			`${HEAD.map((entry) => JSON.stringify(entry)).join("\n")}\n{"id":"e3","type":"mess`,
			"utf8",
		);

		await boot();

		expect(store.getInbound(id)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
		expect(events("boot_send_resend")).toHaveLength(0);
		expect(prompts()).toEqual([]);
	});

	test("a user entry written while the lease is being checked is seen after the lease returns free", async () => {
		const id = sendingRow("배포해 줘");
		writeSession(HEAD);
		lease = () => {
			appendFileSync(sessionFile, `${JSON.stringify(user("e3", "배포해 줘"))}\n`);
			return FREE;
		};
		sessions.open(sessionDir).entries.push(user("e3", "배포해 줘"), assistant("e4", "끝"));

		const result = await boot();

		expect(result.answered).toBe(1);
		expect(store.getInbound(id)?.state).toBe("answered");
		expect(events("boot_send_resend")).toHaveLength(0);
		expect(prompts()).toEqual([]);
	});

	test("a proof error on one row is logged and does not stop other rows", async () => {
		const first = sendingRow("첫 요청");
		const second = sendingRow("둘째 요청", "e1");
		writeSession(HEAD);
		const original = store.getOrigin.bind(store);
		let calls = 0;
		// settleBootToolFreeRows reads getOrigin once per origin first; the second call is the first row's proof.
		store.getOrigin = (originKey: string) => {
			calls += 1;
			if (calls === 2) throw new Error("boom");
			return original(originKey);
		};

		await boot();

		expect(store.getInbound(first)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
		expect(store.getInbound(second)).toMatchObject({ state: "pending", uncertainReason: "boot_resend" });
		expect(events("boot_send_settle_failed")).toHaveLength(1);
		expect(events("boot_send_resend")).toHaveLength(1);
		expect(prompts()).toEqual([]);
	});

	test("a throwing boot sending proof does not skip parking sending rows", async () => {
		const id = sendingRow("배포해 줘");
		writeSession(HEAD);
		const original = store.listInbound.bind(store);
		let sendingCalls = 0;
		// The first state=sending listing comes from settleBootToolFreeRows; throw on the second (the boot sending proof).
		store.listInbound = (filter = {}) => {
			if (filter.state === "sending") {
				sendingCalls += 1;
				if (sendingCalls === 2) throw new Error("db busy");
			}
			return original(filter);
		};

		await boot();

		expect(store.getInbound(id)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
		expect(events("boot_send_proof_failed")).toHaveLength(1);
		expect(events("boot_send_resend")).toHaveLength(0);
		expect(prompts()).toEqual([]);
	});

	test("resendSending refuses a row whose one resend is already spent", () => {
		const id = sendingRow("배포해 줘");
		writeSession(HEAD);
		expect(store.resendSending(id)).toMatchObject({ state: "pending", uncertainReason: "boot_resend" });
		store.claimSending(id, "e2");

		expect(() => store.resendSending(id)).toThrow(/pending/);
		expect(store.getInbound(id)).toMatchObject({ state: "sending", uncertainReason: "boot_resend" });
	});

	function uncertainRow(
		text: string,
		reason: "prompt_timeout" | "send_interrupted" | "steer_threw" | "turn_ended_after_steer",
		cursor: string | null = "e2",
		originKey = ORIGIN,
	): string {
		const id = `u${++counter}`;
		store.recordInbound({
			originKey,
			platformMessageId: id,
			textRef: text,
			threadRef: `300000000000000001:${id}`,
		});
		store.claimSending(id, cursor);
		store.markUncertain(id, reason);
		return id;
	}

	test("uncertain row with positive user + assistant stop settles answered on boot without replaying and clears lane send-fence", async () => {
		const laneOrigin = "lane/L-20261228-01";
		const laneSessionDir = sessionDirFor(join(dir, "sessions"), laneOrigin, 1);
		mkdirSync(laneSessionDir, { recursive: true });
		store.ensureOrigin(laneOrigin, laneSessionDir);
		const laneFile = join(laneSessionDir, "lane.jsonl");
		const id = uncertainRow("작업 마무리해 줘", "prompt_timeout", "e2", laneOrigin);
		expect(uncertainCount(store, laneOrigin)).toBe(1);
		const journal = [...HEAD, user("e3", "작업 마무리해 줘"), assistant("e4", "마무리 완료")];
		writeFileSync(laneFile, `${journal.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
		sessions.open(laneSessionDir).entries.push(...journal.slice(2));

		const result = await boot();

		expect(result).toMatchObject({ answered: 1, interrupted: 0 });
		expect(store.getInbound(id)?.state).toBe("answered");
		expect(uncertainCount(store, laneOrigin)).toBe(0);
		expect(store.listDeliveries({ originKey: laneOrigin }).map((d) => d.body)).toEqual(["마무리 완료"]);
		expect(prompts()).toEqual([]);
		expect(events("boot_uncertain_reached")).toHaveLength(1);
	});

	test("uncertain row followed by a later turn delivers only its own answer", async () => {
		const id = uncertainRow("첫 질문", "send_interrupted", "e2");
		const journal = [
			...HEAD,
			user("e3", "첫 질문"),
			assistant("e4", "첫 답"),
			user("e5", "둘째 질문"),
			assistant("e6", "둘째 답"),
		];
		writeSession(journal);

		const result = await boot();

		expect(result).toMatchObject({ answered: 1, interrupted: 0 });
		expect(store.getInbound(id)?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["첫 답"]);
		expect(prompts()).toEqual([]);
		expect(events("uncertain_receipt_settled")).toHaveLength(1);
	});

	test("steer-uncertain row whose answer was already delivered closes as confirmed_duplicate without duplicate delivery", async () => {
		const id = uncertainRow("끼워넣기 질문", "steer_threw", "e2");
		store.recordAnswer({
			originKey: ORIGIN,
			opRef: "parent:1",
			threadRef: "300000000000000001:p",
			parts: ["이미 나간 답"],
		});
		writeSession([...HEAD, user("e3", "끼워넣기 질문"), assistant("e4", "이미 나간 답")]);

		const result = await boot();

		expect(result.answered).toBe(0);
		expect(store.getInbound(id)).toMatchObject({ state: "discarded", opRef: `confirmed:${id}` });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["이미 나간 답"]);
		expect(events("uncertain_confirmed_duplicate")).toHaveLength(1);
		expect(prompts()).toEqual([]);
	});

	test("uncertain row with user entry only stays uncertain while lease is held and settles interrupted when lease is free", async () => {
		const id = uncertainRow("응답 미완료", "prompt_timeout", "e2");
		const journal = [...HEAD, user("e3", "응답 미완료")];
		writeSession(journal);
		sessions.open(sessionDir).entries.push(...journal.slice(2));
		lease = () => ({ status: "held" });

		await boot();

		expect(store.getInbound(id)?.state).toBe("uncertain");
		expect(events("boot_uncertain_held")).toHaveLength(1);
		expect(prompts()).toEqual([]);

		lease = () => FREE;
		const second = await boot();

		expect(second.interrupted).toBe(1);
		expect(store.getInbound(id)?.state).toBe("failed_notified");
		expect(events("boot_uncertain_reached")).toHaveLength(1);
		expect(prompts()).toEqual([]);
	});

	test("uncertain row without positive proof (no match, wrong epoch, shared cursor, unreadable) stays uncertain and is never replayed", async () => {
		const noMatch = uncertainRow("없는 글", "send_interrupted", "e2");
		const sharedA = uncertainRow("같은 글", "prompt_timeout", "e1");
		const sharedB = uncertainRow("같은 글", "prompt_timeout", "e1");
		const wrongEpoch = uncertainRow("옛 세대 글", "prompt_timeout", "e2");
		store.newEpoch(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 2));
		// Restore old session file onto epoch 2 so only row.epoch mismatch blocks wrongEpoch.
		store.pinSessionFile(ORIGIN, sessionFile);
		writeSession([
			...HEAD,
			user("e3", "같은 글"),
			assistant("e4", "공유 답"),
			user("e5", "옛 세대 글"),
			assistant("e6", "옛 답"),
		]);

		await boot();

		for (const id of [noMatch, sharedA, sharedB, wrongEpoch]) {
			expect(store.getInbound(id)?.state).toBe("uncertain");
		}
		expect(events("boot_send_resend")).toHaveLength(0);
		expect(events("boot_uncertain_reached")).toHaveLength(0);
		expect(events("uncertain_receipt_settled")).toHaveLength(0);
		expect(prompts()).toEqual([]);

		// Unreadable session file also keeps uncertain intact.
		const missingDir = sessionDirFor(join(dir, "sessions"), "discord/dm/missing", 1);
		store.ensureOrigin("discord/dm/missing", missingDir);
		const unreadable = uncertainRow("읽기 불가", "prompt_timeout", "e2", "discord/dm/missing");
		await boot();
		expect(store.getInbound(unreadable)?.state).toBe("uncertain");
	});

	test("sweepUncertainRows settles a completed uncertain row after idle and deduplicates already-delivered steer", async () => {
		const answerId = uncertainRow("유휴 정산 질문", "prompt_timeout", "e2");
		const dupId = uncertainRow("중복 steer", "turn_ended_after_steer", "e4");
		store.recordAnswer({
			originKey: ORIGIN,
			opRef: "parent:2",
			threadRef: "300000000000000001:p2",
			parts: ["중복 답"],
		});
		writeSession([
			...HEAD,
			user("e3", "유휴 정산 질문"),
			assistant("e4", "유휴 정산 완료"),
			user("e5", "중복 steer"),
			assistant("e6", "중복 답"),
		]);

		await sweepUncertainRows({ store, log, originKey: ORIGIN }, undefined, undefined, () => undefined);

		expect(store.getInbound(answerId)?.state).toBe("answered");
		expect(store.getInbound(dupId)).toMatchObject({ state: "discarded", opRef: `confirmed:${dupId}` });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["중복 답", "유휴 정산 완료"]);
		expect(events("uncertain_receipt_settled")).toHaveLength(1);
		expect(events("uncertain_confirmed_duplicate")).toHaveLength(1);
	});

	test.each(["!stop", "!new"] as const)(
		"not_reached sending row with pending %s in same thread is cancelled without resend",
		async (cmd) => {
			const threadRef = "300000000000000001:t-cancel";
			const msgId = `300000000000000001:${750_000_000_000_000_000n + BigInt(++counter)}`;
			const cancelId = `300000000000000001:${750_000_000_000_000_000n + BigInt(++counter)}`;
			store.recordInbound({ originKey: ORIGIN, platformMessageId: msgId, textRef: "취소될 요청", threadRef });
			store.claimSending(msgId, "e2");
			store.recordInbound({ originKey: ORIGIN, platformMessageId: cancelId, textRef: cmd, threadRef });
			writeSession(HEAD);

			await boot();

			const kind = cmd === "!stop" ? "stop" : "new";
			expect(store.getInbound(msgId)).toMatchObject({ state: "discarded", opRef: `${kind}:${cancelId}` });
			expect(events("boot_send_cancelled")).toHaveLength(1);
			expect(events("boot_send_resend")).toHaveLength(0);
			expect(prompts()).toEqual([]);
		},
	);
});
