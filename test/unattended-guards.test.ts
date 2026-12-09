import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createBotDriverFactory, isUnattendedOrigin, withUnattendedEnv } from "../src/daemon/bot-driver";
import {
	AUTONOMOUS_DIALOG_NOTICE,
	autonomousDialogAnswer,
	autonomousDialogRefusal,
	isAutonomousDialogRefused,
	PEER_DISPATCH_DENIED,
	runHostTool,
	turnAutonomyOf,
} from "../src/daemon/host-tool-run";
import { botRpcEnv } from "../src/daemon/run";
import { createLogger } from "../src/log";
import type { OmpSessionDriver } from "../src/omp/driver";
import { parseForm } from "../src/omp/form";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { AGY_DENIED_COMMANDS } from "../src/tasks/worker-tier";
import { makeHome } from "./helpers/bot-home";

function rowOf(overrides: Partial<InboundRow> = {}): InboundRow {
	return {
		platformMessageId: "m-1",
		originKey: "discord/ch/1",
		epoch: 1,
		textRef: "hi",
		state: "dispatched",
		createdAt: 1_000,
		dispatchedAt: 1_000,
		opRef: "op-1",
		entryCursor: null,
		threadRef: "1:1",
		peerUserId: null,
		uncertainReason: null,
		uncertainAt: null,
		injected: false,
		...overrides,
	};
}

describe("unattended guards", () => {
	test("AGY_DENIED_COMMANDS blocks gh write commands and gh api", () => {
		for (const cmd of ["gh pr merge", "gh pr close", "gh release", "gh repo delete", "gh api"] as const) {
			expect(AGY_DENIED_COMMANDS).toContain(cmd);
		}
	});

	test("isUnattendedOrigin and createBotDriverFactory mark monitor, task and lane origins as OMP_UNATTENDED=1", () => {
		expect(isUnattendedOrigin("monitor/m-1")).toBe(true);
		expect(isUnattendedOrigin("jabbu/task/t-1")).toBe(true);
		expect(isUnattendedOrigin("jabbu/work/lane-1")).toBe(true);
		expect(isUnattendedOrigin("discord/dm/123")).toBe(false);
		expect(withUnattendedEnv(botRpcEnv(undefined, {}), true).env.OMP_UNATTENDED).toBe("1");
		expect(withUnattendedEnv(botRpcEnv(undefined, {}), false).env.OMP_UNATTENDED).toBeUndefined();

		const home = makeHome("jabbu-unattended-");
		try {
			const seen: Array<{ origin: string; env: Record<string, string> }> = [];
			const factory = createBotDriverFactory({
				getConfig: () => home.config,
				secretsDir: join(home.dir, "secrets"),
				personaFiles: {
					persona: join(home.dir, "workspace", "persona.md"),
					soul: join(home.dir, "workspace", "soul.md"),
					owner: join(home.dir, "workspace", "owner.md"),
					secrets: { secretsDir: join(home.dir, "secrets"), configFile: join(home.dir, "config.json") },
				},
				onPersonaError: () => undefined,
				clock: { now: () => 1_000 },
				log: createLogger({ clock: { now: () => 1_000 }, sink: () => undefined, redact }),
				ompModel: { provider: "openai", model: "gpt-5" },
				cwdFor: () => home.dir,
				peerTouched: () => false,
				floorsSurfaceFor: () => ({}),
				hostToolsFor: () => [],
				answerDialogsFor: () => undefined,
				rotationContextFor: () => null,
				botRpcEnv: (profile) => botRpcEnv(profile, {}),
				taskDriver: (origin, _dir, rpcEnv) => {
					seen.push({ origin, env: rpcEnv.env });
					return {} as OmpSessionDriver;
				},
			});

			factory("jabbu/task/t-1", join(home.dir, "s-task"));
			expect(seen[0]?.env.OMP_UNATTENDED).toBe("1");
		} finally {
			home.remove();
		}
	});

	test("peer and injected turns block ask/form and peer dispatch via store ledger, and clear on owner steer", async () => {
		const home = makeHome("jabbu-store-autonomy-");
		const store = openStore({
			path: join(home.dir, "jabbu.db"),
			clock: { now: () => 1_000 },
			timezone: "Asia/Seoul",
			redact,
		});
		try {
			const origin = "discord/ch/1";
			store.ensureOrigin(origin, join(home.dir, "sess"));

			// 1. Peer turn
			store.recordInbound({
				platformMessageId: "m-peer",
				originKey: origin,
				textRef: "review",
				threadRef: "1:1",
				peerUserId: "peer-1",
			});
			store.markDispatched("m-peer", { opRef: "op-peer", entryCursor: null });
			const peerBox = {
				turnOpRef: "op-peer",
				trackHostTool: <T>(fn: () => Promise<T>) => fn(),
			} as unknown as Parameters<typeof runHostTool>[0];

			expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: true, peer: true });
			expect(isAutonomousDialogRefused(store, peerBox, origin, "ask")).toBe(true);
			expect(isAutonomousDialogRefused(store, peerBox, origin, "form")).toBe(true);
			expect(isAutonomousDialogRefused(store, peerBox, origin, "select")).toBe(false);
			await expect(
				runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store }),
			).rejects.toThrow(PEER_DISPATCH_DENIED);
			await expect(
				runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
			).resolves.toBe("ok");

			// Owner steer clears autonomy.
			store.recordInbound({ platformMessageId: "m-steer", originKey: origin, textRef: "go", threadRef: "1:1" });
			store.markDispatched("m-steer", { opRef: "op-peer", entryCursor: null });
			expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: false, peer: false });
			expect(isAutonomousDialogRefused(store, peerBox, origin, "ask")).toBe(false);
			await expect(runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
				"ok",
			);

			// 2. Injected turn
			store.recordInbound({
				platformMessageId: "m-inj",
				originKey: origin,
				textRef: "[자동 후속] done",
				threadRef: "1:2",
				injected: true,
			});
			store.markDispatched("m-inj", { opRef: "op-inj", entryCursor: null });
			const injBox = {
				turnOpRef: "op-inj",
				trackHostTool: <T>(fn: () => Promise<T>) => fn(),
			} as unknown as Parameters<typeof runHostTool>[0];

			expect(turnAutonomyOf(store, injBox, origin)).toEqual({ autonomous: true, peer: false });
			expect(isAutonomousDialogRefused(store, injBox, origin, "ask")).toBe(true);
			expect(isAutonomousDialogRefused(store, injBox, origin, "form")).toBe(true);
			const injAsk = {
				method: "ask" as const,
				id: "q",
				questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
			};
			expect(autonomousDialogRefusal(store, injBox, origin, injAsk)).toEqual({
				answers: [{ id: "a", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE }],
			});
			expect(autonomousDialogRefusal(store, peerBox, origin, injAsk)).toBeUndefined();
			await expect(runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
				"ok",
			);

			// Fake unit check with rowOf helper.
			const fakeStore = { listInbound: () => [rowOf({ peerUserId: "p", opRef: "op-1" })] };
			expect(turnAutonomyOf(fakeStore, { turnOpRef: "op-1" }, origin)).toEqual({ autonomous: true, peer: true });
		} finally {
			store.close();
			home.remove();
		}
	});

	test("a refused autonomous ask/form is answered with the notice as free text, never cancelled (cancel aborts the turn)", () => {
		expect(
			autonomousDialogAnswer({
				method: "ask",
				id: "d1",
				questions: [
					{ id: "a", question: "레인으로 열까요?", options: [{ label: "예" }, { label: "아니오" }], recommended: 0 },
					{ id: "b", question: "어느 쪽?", options: [{ label: "왼쪽" }], multi: true },
				],
			}),
		).toEqual({
			answers: [
				{ id: "a", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE },
				{ id: "b", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE },
			],
		});

		const form = parseForm(
			'<form><fieldset><legend>진행?</legend><label><input type="radio" name="go" value="yes" checked> 예</label><label><input type="radio" name="go" value="no"> 아니오</label></fieldset>' +
				'<fieldset><legend>대상</legend><label><input type="checkbox" name="what" value="x"> X</label><label><input type="checkbox" name="what" value="y"> Y</label></fieldset>' +
				'<label>메모 <input type="text" name="note"></label></form>',
		);
		if (form === undefined) throw new Error("form did not parse");
		expect(autonomousDialogAnswer({ method: "form", id: "d2", form })).toEqual({
			data: { go: AUTONOMOUS_DIALOG_NOTICE, what: [AUTONOMOUS_DIALOG_NOTICE], note: AUTONOMOUS_DIALOG_NOTICE },
		});

		expect(autonomousDialogAnswer({ method: "confirm", id: "d3", title: "t", message: "m" })).toBeUndefined();
	});
});
