import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { laneOriginKey } from "../src/core/origin-prefixes";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { hostToolsFor } from "../src/daemon/daemon-host-tools";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { type HostMcpServer, startHostMcpServer } from "../src/daemon/host-mcp-server";
import { wrapHostTools } from "../src/daemon/host-tool-run";
import { createLogger } from "../src/log";
import { acpSessionParams } from "../src/omp/agy-acp-client";
import { clearSecretIndex, REDACTED, redact } from "../src/redact";
import { type HostToolDef, PEER_TOOL_DENIED } from "../src/safety/host-tools";
import {
	CHANNEL,
	discordBinding,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const silentLog = createLogger({
	clock: { now: () => 0 },
	redact: (s) => s,
	sink: () => {},
});

function makeTool(name: string, exec?: HostToolDef["execute"]): HostToolDef {
	return {
		name,
		label: name,
		description: `Test tool ${name}`,
		parameters: {
			type: "object",
			properties: { input: { type: "string" } },
			additionalProperties: false,
		},
		execute: exec ?? (async (params) => `ok:${name}:${String(params.input ?? "")}`),
	};
}

async function rpc(url: string, authHeader: string, body: unknown, extraHeaders?: Record<string, string>) {
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: authHeader,
			...extraHeaders,
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

describe("HostMcpServer", () => {
	const servers: HostMcpServer[] = [];
	const start = () => {
		const srv = startHostMcpServer(silentLog);
		servers.push(srv);
		return srv;
	};

	afterEach(async () => {
		while (servers.length > 0) {
			await servers.pop()?.stop();
		}
		clearSecretIndex();
	});

	test("rejects missing/wrong auth, bad Host, cross-site fetch, bad path/method, and >1MiB body", async () => {
		const srv = start();
		const reg = srv.register("discord:dm:1", [makeTool("jabbu_ping")]);
		const auth = reg.descriptor.headers[0]?.value ?? "";

		// Missing auth -> 401
		const noAuth = await fetch(srv.url, {
			method: "POST",
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(noAuth.status).toBe(401);

		// Wrong Bearer token -> 401
		const badAuth = await rpc(srv.url, "Bearer deadbeef", { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(badAuth.status).toBe(401);

		// DNS rebinding Host -> 421
		const badHost = await rpc(
			srv.url,
			auth,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ host: "evil.example.com" },
		);
		expect(badHost.status).toBe(421);

		// Cross-site fetch -> 403
		const crossSite = await rpc(
			srv.url,
			auth,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
		);
		expect(crossSite.status).toBe(403);

		// GET /mcp -> 405
		const getRes = await fetch(srv.url, { method: "GET", headers: { authorization: auth } });
		expect(getRes.status).toBe(405);

		// POST /other -> 404
		const otherUrl = srv.url.replace(/\/mcp$/, "/other");
		const notFound = await rpc(otherUrl, auth, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(notFound.status).toBe(404);

		// > 1 MiB body -> 413
		const huge = "x".repeat(1024 * 1024 + 64);
		const tooLarge = await rpc(
			srv.url,
			auth,
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { huge } }),
		);
		expect(tooLarge.status).toBe(413);
	});

	test("isolates tools per origin and invalidates token immediately on revoke", async () => {
		const srv = start();
		const regA = srv.register("discord:dm:a", [makeTool("jabbu_tool_a")]);
		const regB = srv.register("discord:dm:b", [makeTool("jabbu_tool_b")]);
		const authA = regA.descriptor.headers[0]?.value ?? "";
		const authB = regB.descriptor.headers[0]?.value ?? "";

		const listA = (await (await rpc(srv.url, authA, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
			result: { tools: Array<{ name: string }> };
		};
		expect(listA.result.tools.map((t) => t.name)).toEqual(["jabbu_tool_a"]);

		// Origin A cannot call origin B's tool
		const crossCall = (await (
			await rpc(srv.url, authA, {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "jabbu_tool_b", arguments: {} },
			})
		).json()) as { error: { code: number } };
		expect(crossCall.error.code).toBe(-32602);

		// Revoke origin A token -> 401; origin B stays valid
		regA.revoke();
		const afterRevokeA = await rpc(srv.url, authA, { jsonrpc: "2.0", id: 3, method: "tools/list" });
		expect(afterRevokeA.status).toBe(401);
		const stillValidB = await rpc(srv.url, authB, { jsonrpc: "2.0", id: 4, method: "tools/list" });
		expect(stillValidB.status).toBe(200);
	});

	test("propagates AbortSignal to running tool on revoke and client abort", async () => {
		const srv = start();
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<boolean>();
		const reg = srv.register("discord:dm:abort", [
			makeTool("jabbu_wait", (_params, { signal }) => {
				started.resolve();
				return new Promise<string>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							aborted.resolve(signal.aborted);
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			}),
		]);
		const auth = reg.descriptor.headers[0]?.value ?? "";
		const inflight = rpc(srv.url, auth, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "jabbu_wait", arguments: {} },
		});
		await started.promise;
		reg.revoke();
		expect(await aborted.promise).toBe(true);
		const res = (await (await inflight).json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
		expect(res.result.isError).toBe(true);

		// Client-side abort
		const started2 = Promise.withResolvers<void>();
		const aborted2 = Promise.withResolvers<boolean>();
		const reg2 = srv.register("discord:dm:abort2", [
			makeTool("jabbu_wait2", (_params, { signal }) => {
				started2.resolve();
				return new Promise<string>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							aborted2.resolve(signal.aborted);
							reject(new Error("client aborted"));
						},
						{ once: true },
					);
				});
			}),
		]);
		const auth2 = reg2.descriptor.headers[0]?.value ?? "";
		const clientAc = new AbortController();
		const inflight2 = fetch(srv.url, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: auth2 },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "jabbu_wait2", arguments: {} },
			}),
			signal: clientAc.signal,
		}).catch(() => undefined);
		await started2.promise;
		clientAc.abort();
		expect(await aborted2.promise).toBe(true);
		await inflight2;
	});

	test("handles JSON-RPC lifecycle, peer guard errors, and invalid params/methods", async () => {
		const srv = start();
		let peerTouched = false;
		const guarded = wrapHostTools(
			[
				makeTool("jabbu_guarded", async (params) => {
					if (peerTouched) throw new Error(PEER_TOOL_DENIED);
					return `ran:${String(params.input ?? "")}`;
				}),
			],
			undefined,
			"discord:ch:1",
			undefined,
		);
		const reg = srv.register("discord:ch:1", guarded);
		const auth = reg.descriptor.headers[0]?.value ?? "";

		const init = (await (
			await rpc(srv.url, auth, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
		).json()) as {
			result: { protocolVersion: string; serverInfo: { name: string } };
		};
		expect(init.result.protocolVersion).toBe("2025-03-26");
		expect(init.result.serverInfo.name).toBe("jabbu-host-tools");

		const notif = await rpc(srv.url, auth, { jsonrpc: "2.0", method: "notifications/initialized" });
		expect(notif.status).toBe(202);

		const okCall = (await (
			await rpc(srv.url, auth, {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "jabbu_guarded", arguments: { input: "hello" } },
			})
		).json()) as { result: { isError: boolean; content: Array<{ type: string; text: string }> } };
		expect(okCall.result.isError).toBe(false);
		expect(okCall.result.content[0]?.text).toBe("ran:hello");

		// Peer touched -> isError: true with PEER_TOOL_DENIED
		peerTouched = true;
		const deniedCall = (await (
			await rpc(srv.url, auth, {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "jabbu_guarded", arguments: { input: "hello" } },
			})
		).json()) as { result: { isError: boolean; content: Array<{ type: string; text: string }> } };
		expect(deniedCall.result.isError).toBe(true);
		expect(deniedCall.result.content[0]?.text).toContain(PEER_TOOL_DENIED);

		// Non-object arguments -> -32602
		const badArgs = (await (
			await rpc(srv.url, auth, {
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "jabbu_guarded", arguments: ["not-an-object"] },
			})
		).json()) as { error: { code: number } };
		expect(badArgs.error.code).toBe(-32602);

		// Unknown method -> -32601
		const badMethod = (await (
			await rpc(srv.url, auth, { jsonrpc: "2.0", id: 5, method: "resources/list" })
		).json()) as { error: { code: number } };
		expect(badMethod.error.code).toBe(-32601);
	});

	test("acpSessionParams passes mcpServers when given and defaults to []", () => {
		const srv = start();
		const reg = srv.register("discord:dm:acp", [makeTool("jabbu_ping")]);
		const withMcp = acpSessionParams({ cwd: ".", mcpServers: [reg.descriptor] });
		expect(withMcp.mcpServers).toEqual([reg.descriptor]);
		const withoutMcp = acpSessionParams({ cwd: "." });
		expect(withoutMcp.mcpServers).toEqual([]);
	});

	test("registers host MCP session token in ephemeral secret index and keeps masking after revoke", () => {
		const srv = start();
		const reg = srv.register("discord:dm:redact", [makeTool("jabbu_ping")]);
		const token = (reg.descriptor.headers[0]?.value ?? "").replace(/^Bearer /, "");
		expect(token).toMatch(/^[0-9a-f]{64}$/);
		const reversed = [...token].reverse().join("");
		const b64 = Buffer.from(token, "utf8").toString("base64").replaceAll("=", "");

		expect(redact(`leak ${token}`)).toBe(`leak ${REDACTED}`);
		expect(redact(`rev ${reversed}`)).toBe(`rev ${REDACTED}`);
		expect(redact(`b64 ${b64}`)).toBe(`b64 ${REDACTED}`);

		reg.revoke();
		expect(redact(`post-revoke ${token}`)).toBe(`post-revoke ${REDACTED}`);
	});
});

// Which host tools each origin kind is offered. The owner-DM persona session alone gets the monitor tools, and the
// lane board exists only where lanes run: the set is fixed for a child's life, so a tool schema a session never uses
// is prompt tokens (and a wrong prompt line) on every first call of that session.
describe("host-tools-scope", () => {
	// gitleaks:allow (fake snowflakes below)
	const LANE_CH = "300000000000000002";
	const ROOT_TS = "300000000000000003";
	const PEER = "300000000000000004";
	const PEER_MESSAGE = "300000000000000005";

	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
	const THREAD_ORIGIN = `${CHANNEL_ORIGIN}/t/${ROOT_TS}`;
	const LANE = laneOriginKey("scope");

	/** `buildHostTools` order: dispatch (chat only), upload, approval. */
	const CHAT_BASE = ["jabbu_dispatch", "discord_send_file", "jabbu_request_approval"];
	const MONITORS = ["jabbu_monitor_add", "jabbu_monitor_list", "jabbu_monitor_remove"];
	const BOARD = ["jabbu_board_post", "jabbu_board_read"];
	const SECRET = ["jabbu_request_secret"];

	const sorted = (names: readonly string[]): string[] => [...names].sort();
	const log = createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact });

	let home: TestHome;
	let daemon: Daemon;

	/** The test home's config with a server lane channel, so a channel origin can open a lane too. */
	function configWithLaneChannel(): JabbuConfig {
		const discord = home.config.channels.discord as NonNullable<JabbuConfig["channels"]["discord"]>;
		return {
			...home.config,
			channels: { ...home.config.channels, discord: { ...discord, laneChannelId: LANE_CH } },
		};
	}

	beforeEach(async () => {
		home = makeHome("jabbu-host-tools-scope-");
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: configWithLaneChannel(),
			channels: [discordBinding(new WaitingDiscordTransport())],
			log,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const names = (originKey: string): string[] => daemon.hostToolsFor(originKey).map((tool) => tool.name);

	describe("host tool scope by origin kind", () => {
		test("the owner DM gets the monitors, the work start, the board and onboarding", () => {
			expect(sorted(names(DM_ORIGIN))).toEqual(
				sorted([...CHAT_BASE, ...MONITORS, "jabbu_work_start", ...BOARD, ...SECRET, "jabbu_onboarding"]),
			);
		});

		test("a server channel body keeps work start, upload, approval and the board, and gets no monitor tools", () => {
			expect(sorted(names(CHANNEL_ORIGIN))).toEqual(
				sorted([...CHAT_BASE, "jabbu_work_start", ...BOARD, ...SECRET, "jabbu_onboarding"]),
			);
		});

		test("a thread keeps the same chat tools as its channel, and gets no monitor tools", () => {
			expect(sorted(names(THREAD_ORIGIN))).toEqual(
				sorted([...CHAT_BASE, "jabbu_work_start", ...BOARD, ...SECRET, "jabbu_onboarding"]),
			);
		});

		test("a lane gets its own tools and the board, never work start or monitor tools", () => {
			if (daemon.store === undefined) throw new Error("store missing");
			daemon.store.insertLane({
				name: "scope",
				title: "scope check",
				threadRef: `${LANE_CH}:${ROOT_TS}`,
				originKey: LANE,
				cwd: home.dir,
				sessionDir: join(home.dir, "sessions", "scope"),
				meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
			});
			const laneNames = names(LANE);
			expect(sorted(laneNames)).toEqual(
				sorted([
					"discord_send_file",
					"jabbu_request_approval",
					"jabbu_lane_progress",
					"jabbu_claim_done",
					...BOARD,
					...SECRET,
				]),
			);
		});

		test("a peer-touched conversation is offered the reduced base set only, monitors included", () => {
			if (daemon.store === undefined) throw new Error("store missing");
			daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
			daemon.store.recordInbound({
				originKey: DM_ORIGIN,
				platformMessageId: PEER_MESSAGE,
				textRef: "peer bot ask",
				threadRef: `${OWNER_DM}:-`,
				peerUserId: PEER,
			});
			expect(names(DM_ORIGIN)).toEqual(CHAT_BASE);
		});

		test("without lanes a context gets no board tools; the owner DM keeps its monitors", () => {
			if (daemon.store === undefined) throw new Error("store missing");
			const ctx = {
				options: { config: configWithLaneChannel(), channels: [] } as unknown as DaemonOptions,
				clock: { now: () => 0 },
				log,
				store: daemon.store,
				channels: {},
				broker: {},
				lanes: undefined,
			} as unknown as DaemonContext;
			const toolsOf = (originKey: string) => hostToolsFor(ctx, originKey).map((tool) => tool.name);
			expect(sorted(toolsOf(CHANNEL_ORIGIN))).toEqual(sorted([...CHAT_BASE, ...SECRET, "jabbu_onboarding"]));
			expect(sorted(toolsOf(DM_ORIGIN))).toEqual(sorted([...CHAT_BASE, ...MONITORS, ...SECRET, "jabbu_onboarding"]));
		});
	});
});
