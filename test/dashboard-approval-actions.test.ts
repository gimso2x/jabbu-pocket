import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelPort, MessageRef } from "../src/channel/port";
import { ChannelRegistry } from "../src/channel/registry";
import { renderItemDetail } from "../src/dashboard/detail";
import { SCRIPT } from "../src/dashboard/html";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import { ApprovalBroker } from "../src/safety/approval";
import { Store } from "../src/store/db";
import { createWebRouterContext, handleWebRequest } from "../src/web/routes";
import { until } from "./helpers/process-wait";

function makeFakePort() {
	let seq = 1;
	const edited: Array<{ ref: MessageRef; text: string }> = [];
	const port: ChannelPort = {
		platform: "discord",
		post: async (target) => ({ platform: "discord", conversationId: target.conversationId, messageId: String(seq++) }),
		edit: async (ref, msg) => {
			edited.push({ ref, text: msg.text });
		},
		react: async () => {},
		uploadFile: async () => ({ fileId: String(seq++) }),
		permalink: async () => undefined,
		mentionUser: (id) => `<@${id}>`,
	};
	return { port, edited };
}

function makeBroker() {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-appr-act-"));
	const store = new Store({
		path: join(dir, "jabbu.db"),
		clock: { now: () => Date.now() },
		redact: (text) => text,
		timezone: "Asia/Seoul",
	});
	const { port, edited } = makeFakePort();
	const channels = new ChannelRegistry();
	channels.register(port);
	const broker = new ApprovalBroker({
		channels,
		store,
		ownerUserId: "U_OWNER",
		log: { debug() {}, info() {}, warn() {}, error() {} },
		timeoutMs: 60_000,
		timezone: "Asia/Seoul",
	});
	const cleanup = () => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	};
	return { broker, store, edited, cleanup };
}

describe("ApprovalBroker web direct actions", () => {
	test("describeLive + decideFromWeb settles a pending approval and updates the card", async () => {
		const { broker, store, cleanup } = makeBroker();
		try {
			const wait = broker.request("300000000000000001", "배포 승인 요청");
			const id = "300000000000000001:1";
			await until(() => broker.describeLive(id) !== undefined, "the approval card is pending");
			expect(store.getApproval(id)?.status).toBe("pending");
			expect(broker.describeLive(id)).toEqual({
				kind: "approval",
				buttons: [
					{ action: "approve", label: "승인", style: "primary" },
					{ action: "deny", label: "거부", style: "danger" },
				],
				canReply: true,
			});
			expect(broker.decideFromWeb(id, "approve")).toBe(true);
			expect(await wait).toBe("approved");
			expect(broker.describeLive(id)).toBeUndefined();
			expect(broker.decideFromWeb(id, "deny")).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("replyFromWeb settles a pending approval with owner text", async () => {
		const { broker, cleanup } = makeBroker();
		try {
			const wait = broker.ask("300000000000000001", "질문입니다");
			const id = "300000000000000001:1";
			await until(() => broker.describeLive(id) !== undefined, "the agent card is pending");
			expect(broker.replyFromWeb(id, "A안으로 진행해 주세요")).toBe(true);
			const outcome = await wait;
			expect(outcome).toEqual({ replied: "A안으로 진행해 주세요" });
			expect(broker.replyFromWeb(id, "중복")).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("choose exposes live button labels, updates on handle.update, and accepts button click + text reply", async () => {
		const { broker, cleanup } = makeBroker();
		try {
			const handle = await broker.choose(
				{ channel: "300000000000000001", originKey: "discord/ch/300000000000000001" },
				{ text: "선택하세요", buttons: ["1안", "2안"], recommended: [0], fallback: "1안" },
			);
			const id = "300000000000000001:1";
			expect(broker.describeLive(id)).toEqual({
				kind: "choice",
				buttons: [
					{ action: "0", label: "1안", style: "primary" },
					{ action: "1", label: "2안" },
				],
				canReply: true,
			});
			await handle.update("다음 질문", ["계속", "중단"]);
			expect(broker.describeLive(id)?.buttons.map((b) => b.label)).toEqual(["계속", "중단"]);
			expect(broker.decideFromWeb(id, "1")).toBe(true);
			expect(await handle.next()).toEqual({ kind: "choice", index: 1 });
			expect(broker.replyFromWeb(id, "직접 입력")).toBe(true);
			expect(await handle.next()).toEqual({ kind: "text", text: "직접 입력" });
			await handle.close("완료");
			expect(broker.describeLive(id)).toBeUndefined();
		} finally {
			cleanup();
		}
	});
});

describe("web approval routes and dashboard detail", () => {
	test("GET live + POST decide/reply enforce auth, CSRF, and forward decoded approval id", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-web-appr-"));
		const tokenPath = join(dir, "web-local.token");
		const token = "a".repeat(64);
		await Bun.write(tokenPath, `${token}\n`);
		chmodSync(tokenPath, 0o600);
		const seen: unknown[] = [];
		const ctx = createWebRouterContext({
			homeDir: dir,
			auth: { ownerEmails: [], localTokenPath: tokenPath, accessTeamDomain: "", accessAud: "" },
			callDaemon: async (req) => {
				seen.push(req);
				const op = (req as { op?: string }).op;
				if (op === "approval_live") return { ok: true, live: { kind: "approval", buttons: [], canReply: true } };
				return { ok: true, text: "응답을 처리했어요" };
			},
		});
		const dummyStream = () => new Response("");
		try {
			const unauth = await handleWebRequest(
				new Request("http://127.0.0.1/api/web/approval/C1%3A100"),
				"/api/web/approval/C1%3A100",
				new URL("http://127.0.0.1/api/web/approval/C1%3A100"),
				ctx,
				{},
				dummyStream,
			);
			expect(unauth.status).toBe(401);

			const liveRes = await handleWebRequest(
				new Request("http://127.0.0.1/api/web/approval/C1%3A100", {
					headers: { authorization: `Bearer ${token}` },
				}),
				"/api/web/approval/C1%3A100",
				new URL("http://127.0.0.1/api/web/approval/C1%3A100"),
				ctx,
				{},
				dummyStream,
			);
			expect(liveRes.status).toBe(200);
			const csrf = liveRes.headers.get("x-jabbu-csrf") ?? "";
			const cookie = (liveRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
			expect(csrf).not.toBe("");
			expect(seen[0]).toEqual({ op: "approval_live", id: "C1:100" });

			const noCsrf = await handleWebRequest(
				new Request("http://127.0.0.1/api/web/approval/C1%3A100/decide", {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ action: "approve" }),
				}),
				"/api/web/approval/C1%3A100/decide",
				new URL("http://127.0.0.1/api/web/approval/C1%3A100/decide"),
				ctx,
				{},
				dummyStream,
			);
			expect(noCsrf.status).toBe(403);

			const decideRes = await handleWebRequest(
				new Request("http://127.0.0.1/api/web/approval/C1%3A100/decide", {
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						"sec-fetch-site": "same-origin",
						"x-jabbu-csrf": csrf,
						cookie,
					},
					body: JSON.stringify({ action: "approve" }),
				}),
				"/api/web/approval/C1%3A100/decide",
				new URL("http://127.0.0.1/api/web/approval/C1%3A100/decide"),
				ctx,
				{},
				dummyStream,
			);
			expect(decideRes.status).toBe(200);
			expect(seen[1]).toEqual({ op: "approval_decide", id: "C1:100", action: "approve" });

			const replyRes = await handleWebRequest(
				new Request("http://127.0.0.1/api/web/approval/C1%3A100/reply", {
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						"sec-fetch-site": "same-origin",
						"x-jabbu-csrf": csrf,
						cookie,
					},
					body: JSON.stringify({ text: "진행해요" }),
				}),
				"/api/web/approval/C1%3A100/reply",
				new URL("http://127.0.0.1/api/web/approval/C1%3A100/reply"),
				ctx,
				{},
				dummyStream,
			);
			expect(replyRes.status).toBe(200);
			expect(seen[2]).toEqual({ op: "approval_reply", id: "C1:100", text: "진행해요" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("renderItemDetail mounts data-approval-act for pending approvals only and SCRIPT compiles", () => {
		const snap = {
			approvals: {
				ok: true,
				items: [
					{
						approvalId: "C1:100",
						summary: "배포 승인",
						title: "배포 승인",
						createdAt: "2026-12-08T00:00:00Z",
						expiresAt: "2026-12-08T00:30:00Z",
						originKey: "discord/ch/300000000000000001",
						originThreadRef: null,
						detail: null,
						cardUrl: null,
						originUrl: null,
						remainingMs: 600_000,
						originLabel: "Discord 채널 C1 메인",
					},
				],
				recent: [
					{
						approvalId: "C1:99",
						summary: "지난 승인",
						title: "지난 승인",
						status: "approved",
						createdAt: "2026-12-08T00:00:00Z",
						decidedAt: "2026-12-08T00:01:00Z",
						tookMs: 60_000,
						originKey: "discord/ch/300000000000000001",
						originThreadRef: null,
						detail: null,
						cardUrl: null,
						originUrl: null,
						originLabel: "Discord 채널 C1 메인",
					},
				],
				stats: { days: 7, approved: 1, denied: 0, expired: 0, replied: 0, medianAnswerMs: 60_000 },
			},
		} as unknown as DashboardSnapshot;
		const pendingHtml = renderItemDetail(snap, "approvals", "C1:100");
		expect(pendingHtml).toContain("data-approval-act");
		expect(pendingHtml).toContain("data-approval-btns");
		expect(pendingHtml).toContain("data-approval-form");
		const settledHtml = renderItemDetail(snap, "approvals", "C1:99");
		expect(settledHtml).not.toContain("data-approval-act");
		expect(() => new Function(SCRIPT)).not.toThrow();
		expect(SCRIPT).toContain("approvalAct.paint");
	});
});
