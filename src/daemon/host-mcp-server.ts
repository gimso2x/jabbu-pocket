import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Logger } from "../log";
import { indexEphemeralSecretValue } from "../redact";
import { guardRequest, hostAllowlist } from "../safety/host-guard";
import type { HostToolDef } from "../safety/host-tools";

const MAX_BODY_BYTES = 1024 * 1024;
const BASE_HEADERS = { "cache-control": "no-store" } as const;
const JSON_HEADERS = { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8" } as const;
const TEXT_HEADERS = { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" } as const;

export interface McpServerRegistration {
	/** ACP `mcpServers`에 그대로 넣을 HTTP MCP 서버 명세 */
	readonly descriptor: {
		readonly type: "http";
		readonly name: "jabbu-host-tools";
		readonly url: string;
		readonly headers: ReadonlyArray<{ readonly name: "Authorization"; readonly value: string }>;
	};
	/** 드라이버 stop() 시 호출: 토큰 즉시 폐기 및 진행 중 요청 abort */
	revoke(): void;
}

export interface HostMcpServer {
	readonly url: string;
	register(originKey: string, tools: readonly HostToolDef[]): McpServerRegistration;
	stop(): Promise<void>;
}

interface RegisteredSession {
	readonly tokenBuf: Buffer;
	readonly originKey: string;
	readonly tools: readonly HostToolDef[];
	readonly abort: AbortController;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRpcResult(id: unknown, result: unknown): Response {
	return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: JSON_HEADERS });
}

function jsonRpcError(id: unknown, code: number, message: string, status = 200): Response {
	return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
		status,
		headers: JSON_HEADERS,
	});
}

async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
	const contentLength = req.headers.get("content-length");
	if (contentLength !== null) {
		const parsed = Number(contentLength);
		if (Number.isFinite(parsed) && parsed > maxBytes) return null;
	}
	if (!req.body) return "";
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				try {
					await reader.cancel();
				} catch {
					// catch-ok: stream cancel failure while rejecting an oversized body is harmless
				}
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

function linkAbortSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
	const ac = new AbortController();
	if (a.aborted) {
		ac.abort(a.reason);
		return { signal: ac.signal, cleanup: () => {} };
	}
	if (b.aborted) {
		ac.abort(b.reason);
		return { signal: ac.signal, cleanup: () => {} };
	}
	const onA = () => ac.abort(a.reason);
	const onB = () => ac.abort(b.reason);
	a.addEventListener("abort", onA, { once: true });
	b.addEventListener("abort", onB, { once: true });
	return {
		signal: ac.signal,
		cleanup: () => {
			a.removeEventListener("abort", onA);
			b.removeEventListener("abort", onB);
		},
	};
}

export function startHostMcpServer(log: Logger): HostMcpServer {
	const sessions = new Map<string, RegisteredSession>();
	const allowedHosts = hostAllowlist();

	function authenticate(req: Request): RegisteredSession | undefined {
		const auth = req.headers.get("authorization");
		if (auth === null || !auth.startsWith("Bearer ")) return undefined;
		const candidate = Buffer.from(auth.slice("Bearer ".length));
		let matched: RegisteredSession | undefined;
		for (const entry of sessions.values()) {
			if (candidate.length === entry.tokenBuf.length && timingSafeEqual(candidate, entry.tokenBuf)) {
				matched = entry;
			}
		}
		return matched;
	}

	async function handleRpc(req: Request, session: RegisteredSession, body: Record<string, unknown>): Promise<Response> {
		const id = "id" in body ? body.id : null;
		const method = body.method;
		if (body.jsonrpc !== "2.0" || typeof method !== "string") {
			return jsonRpcError(id, -32600, "Invalid Request", 400);
		}
		if (method === "initialize") {
			return jsonRpcResult(id, {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "jabbu-host-tools", version: "1" },
			});
		}
		if (method === "notifications/initialized") {
			return new Response(null, { status: 202, headers: BASE_HEADERS });
		}
		if (method === "tools/list") {
			return jsonRpcResult(id, {
				tools: session.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.parameters,
				})),
			});
		}
		if (method === "tools/call") {
			const params = body.params;
			if (!isPlainObject(params) || typeof params.name !== "string") {
				return jsonRpcError(id, -32602, "Invalid params: tool name is required");
			}
			const rawArgs = params.arguments;
			if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
				return jsonRpcError(id, -32602, "Invalid params: arguments must be an object");
			}
			const tool = session.tools.find((t) => t.name === params.name);
			if (tool === undefined) {
				return jsonRpcError(id, -32602, `Unknown tool: ${params.name}`);
			}
			const linked = linkAbortSignals(req.signal, session.abort.signal);
			try {
				const text = await tool.execute(rawArgs ?? {}, { signal: linked.signal });
				return jsonRpcResult(id, { content: [{ type: "text", text }], isError: false });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log.warn("host_mcp_tool_error", { origin: session.originKey, tool: tool.name, error: message });
				return jsonRpcResult(id, { content: [{ type: "text", text: message }], isError: true });
			} finally {
				linked.cleanup();
			}
		}
		return jsonRpcError(id, -32601, `Method not found: ${method}`);
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req: Request): Promise<Response> {
			const refused = guardRequest(req, allowedHosts, { ...BASE_HEADERS });
			if (refused !== undefined) return refused;
			const pathname = new URL(req.url).pathname;
			if (pathname !== "/mcp") return new Response("not found\n", { status: 404, headers: TEXT_HEADERS });
			if (req.method !== "POST") {
				return new Response("method not allowed\n", {
					status: 405,
					headers: { ...TEXT_HEADERS, allow: "POST" },
				});
			}
			const session = authenticate(req);
			if (session === undefined) return new Response("unauthorized\n", { status: 401, headers: TEXT_HEADERS });
			const text = await readBoundedText(req, MAX_BODY_BYTES);
			if (text === null) return new Response("payload too large\n", { status: 413, headers: TEXT_HEADERS });
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return jsonRpcError(null, -32700, "Parse error", 400);
			}
			if (!isPlainObject(parsed)) return jsonRpcError(null, -32600, "Invalid Request", 400);
			return handleRpc(req, session, parsed);
		},
	});

	const url = `http://127.0.0.1:${server.port}/mcp`;
	log.info("host_mcp_started", { url });

	return {
		url,
		register(originKey: string, tools: readonly HostToolDef[]): McpServerRegistration {
			const token = randomBytes(32).toString("hex");
			indexEphemeralSecretValue(token);
			const entry: RegisteredSession = {
				tokenBuf: Buffer.from(token),
				originKey,
				tools: [...tools],
				abort: new AbortController(),
			};
			sessions.set(token, entry);
			return {
				descriptor: {
					type: "http",
					name: "jabbu-host-tools",
					url,
					headers: [{ name: "Authorization", value: `Bearer ${token}` }],
				},
				revoke() {
					sessions.delete(token);
					entry.abort.abort("revoked");
				},
			};
		},
		async stop(): Promise<void> {
			for (const entry of sessions.values()) entry.abort.abort("server stopped");
			sessions.clear();
			await server.stop(true);
		},
	};
}
