import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentKind } from "../src/config";
import { isUnattendedOrigin, withUnattendedEnv } from "../src/daemon/bot-driver";
import {
	isPeerDialogRefused,
	PEER_APPROVAL_DENIED,
	PEER_DIALOG_NOTICE,
	PEER_DISPATCH_DENIED,
	peerDialogRefusal,
	runHostTool,
	turnAutonomyOf,
	wrapHostTools,
} from "../src/daemon/host-tool-run";
import { botRpcEnv } from "../src/daemon/run";
import { getRuntime, runtimeHasHostTools } from "../src/daemon/runtime";
import { parseForm } from "../src/omp/form";
import { redact } from "../src/redact";
import { noticeAnswer } from "../src/safety/choice-common";
import { openStore } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { makeHome } from "./helpers/bot-home";

test("routes undefined/omp/agy to their runtimes with expected capabilities", () => {
	const def = getRuntime(undefined);
	const omp = getRuntime("omp");
	const agy = getRuntime("agy");
	expect(def).toBe(omp);
	expect(omp.kind).toBe("omp");
	expect(omp.capabilities).toEqual({ hostTools: true, hostMcp: false, ownerDialogs: true });
	expect(agy.kind).toBe("agy");
	expect(agy.capabilities).toEqual({ hostTools: true, hostMcp: true, ownerDialogs: false });
});

test("throws on unknown runtime kind", () => {
	expect(() => getRuntime("unknown-kind" as AgentKind)).toThrow("unknown agent runtime");
});

test("runtimeHasHostTools matches runtime capabilities and live HostMcpServer readiness", () => {
	expect(runtimeHasHostTools(undefined, false)).toBe(true);
	expect(runtimeHasHostTools("omp", false)).toBe(true);
	expect(runtimeHasHostTools("omp", true)).toBe(true);
	expect(runtimeHasHostTools("agy", true)).toBe(true);
	expect(runtimeHasHostTools("agy", false)).toBe(false);
});

const hostToolBox = (turnOpRef: string): Parameters<typeof runHostTool>[0] =>
	({ turnOpRef, trackHostTool: <T>(fn: () => Promise<T>) => fn() }) as unknown as Parameters<typeof runHostTool>[0];

test("isUnattendedOrigin and withUnattendedEnv mark monitor, task and lane origins as OMP_UNATTENDED=1", () => {
	expect(isUnattendedOrigin("monitor/m-1")).toBe(true);
	expect(isUnattendedOrigin("jabbu/task/t-1")).toBe(true);
	expect(isUnattendedOrigin("jabbu/work/lane-1")).toBe(true);
	expect(isUnattendedOrigin("discord/dm/123")).toBe(false);
	expect(withUnattendedEnv(botRpcEnv(undefined, {}), true).env.OMP_UNATTENDED).toBe("1");
	expect(withUnattendedEnv(botRpcEnv(undefined, {}), false).env.OMP_UNATTENDED).toBeUndefined();
});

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

test("peer turns block ask/form and dispatch, injected turns keep their cards, both clear on owner steer", async () => {
	const home = makeHome("jabbu-store-autonomy-");
	const store = openStore({
		path: join(home.dir, "jabbu.db"),
		clock: { now: () => 1_000 },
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
		const peerBox = hostToolBox("op-peer");

		expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: true, peer: true });
		expect(isPeerDialogRefused(store, peerBox, origin, "ask")).toBe(true);
		expect(isPeerDialogRefused(store, peerBox, origin, "form")).toBe(true);
		expect(isPeerDialogRefused(store, peerBox, origin, "select")).toBe(false);
		await expect(runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).rejects.toThrow(
			PEER_DISPATCH_DENIED,
		);
		let approvalCalls = 0;
		await expect(
			runHostTool(
				peerBox,
				origin,
				async () => {
					approvalCalls += 1;
					return "ok";
				},
				{ toolName: "jabbu_request_approval", store },
			),
		).rejects.toThrow(PEER_APPROVAL_DENIED);
		expect(approvalCalls).toBe(0);
		const [wrappedApproval] = wrapHostTools(
			[
				{
					name: "jabbu_request_approval",
					label: "approval",
					description: "approval",
					parameters: {},
					execute: async () => {
						approvalCalls += 1;
						return "ok";
					},
				},
			],
			peerBox,
			origin,
			store,
		);
		await expect(wrappedApproval?.execute({}, { signal: new AbortController().signal })).rejects.toThrow(
			PEER_APPROVAL_DENIED,
		);
		expect(approvalCalls).toBe(0);
		expect(
			peerDialogRefusal(store, peerBox, origin, {
				method: "ask",
				id: "q",
				questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
			}),
		).toEqual({ answers: [{ id: "a", selectedOptions: [], customInput: PEER_DIALOG_NOTICE }] });
		await expect(
			runHostTool(peerBox, origin, async () => "ok", { toolName: "discord_send_file", store }),
		).resolves.toBe("ok");

		// Owner steer clears autonomy.
		store.recordInbound({ platformMessageId: "m-steer", originKey: origin, textRef: "go", threadRef: "1:1" });
		store.markDispatched("m-steer", { opRef: "op-peer", entryCursor: null });
		expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: false, peer: false });
		expect(isPeerDialogRefused(store, peerBox, origin, "ask")).toBe(false);
		await expect(runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
			"ok",
		);
		await expect(
			runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
		).resolves.toBe("ok");

		// 2. Injected turn
		store.recordInbound({
			platformMessageId: "m-inj",
			originKey: origin,
			textRef: "[자동 후속] done",
			threadRef: "1:2",
			injected: true,
		});
		store.markDispatched("m-inj", { opRef: "op-inj", entryCursor: null });
		const injBox = hostToolBox("op-inj");

		expect(turnAutonomyOf(store, injBox, origin)).toEqual({ autonomous: true, peer: false });
		expect(isPeerDialogRefused(store, injBox, origin, "ask")).toBe(false);
		expect(isPeerDialogRefused(store, injBox, origin, "form")).toBe(false);
		const injAsk = {
			method: "ask" as const,
			id: "q",
			questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
		};
		expect(peerDialogRefusal(store, injBox, origin, injAsk)).toBeUndefined();
		await expect(runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
			"ok",
		);
		await expect(
			runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
		).resolves.toBe("ok");

		// Fake unit check with rowOf helper.
		const fakeStore = { listInbound: () => [rowOf({ peerUserId: "p", opRef: "op-1" })] };
		expect(turnAutonomyOf(fakeStore, { turnOpRef: "op-1" }, origin)).toEqual({ autonomous: true, peer: true });
	} finally {
		store.close();
		home.remove();
	}
});

test("a refused peer ask/form is answered with the notice as free text, never cancelled (cancel aborts the turn)", () => {
	expect(
		noticeAnswer(
			{
				method: "ask",
				id: "d1",
				questions: [
					{ id: "a", question: "레인으로 열까요?", options: [{ label: "예" }, { label: "아니오" }], recommended: 0 },
					{ id: "b", question: "어느 쪽?", options: [{ label: "왼쪽" }], multi: true },
				],
			},
			PEER_DIALOG_NOTICE,
		),
	).toEqual({
		answers: [
			{ id: "a", selectedOptions: [], customInput: PEER_DIALOG_NOTICE },
			{ id: "b", selectedOptions: [], customInput: PEER_DIALOG_NOTICE },
		],
	});

	const form = parseForm(
		'<form><fieldset><legend>진행?</legend><label><input type="radio" name="go" value="yes" checked> 예</label><label><input type="radio" name="go" value="no"> 아니오</label></fieldset>' +
			'<fieldset><legend>대상</legend><label><input type="checkbox" name="what" value="x"> X</label><label><input type="checkbox" name="what" value="y"> Y</label></fieldset>' +
			'<label>메모 <input type="text" name="note"></label>' +
			'<label>지역 <select name="region"><option value="kr">KR</option></select></label>' +
			'<label><input type="checkbox" name="tests" value="yes" checked> 시험</label></form>',
	);
	if (form === undefined) throw new Error("form did not parse");
	expect(noticeAnswer({ method: "form", id: "d2", form }, PEER_DIALOG_NOTICE)).toEqual({
		data: { go: PEER_DIALOG_NOTICE, what: [PEER_DIALOG_NOTICE], note: PEER_DIALOG_NOTICE },
	});
	const selects = parseForm(
		'<form><label>도구 <select name="tools" multiple><option value="a">A</option><option value="b">B</option></select></label></form>',
	);
	if (selects === undefined) throw new Error("form did not parse");
	// No field takes free text: the notice goes in a shape omp reads before it refuses the value, so it quotes it.
	expect(noticeAnswer({ method: "form", id: "d4", form: selects }, PEER_DIALOG_NOTICE)).toEqual({
		data: { tools: [PEER_DIALOG_NOTICE] },
	});

	expect(noticeAnswer({ method: "confirm", id: "d3", title: "t", message: "m" }, PEER_DIALOG_NOTICE)).toBeUndefined();
});
