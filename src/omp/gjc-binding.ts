// Which gjc SDK session an origin is bound to: a `gjc-session.json` pointer under the origin's session dir, resumed when
// the broker still serves it, created under a durable idempotency key otherwise, rebound to the next epoch at most once
// when gjc reports the key condemned. Classification uses the structured error code only.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { GjcBroker } from "./gjc-broker";
import { GjcError, isRebindableCode, isSessionGoneCode } from "./gjc-contract";
import { recordOf } from "./gjc-relay";

export type GjcBrokerPort = Pick<
	GjcBroker,
	"createSession" | "resumeSession" | "inspectSession" | "spawnRelay" | "terminateHost"
>;

export interface GjcMcpDescriptor {
	type: "http";
	name: string;
	url: string;
	headers: ReadonlyArray<{ name: string; value: string }>;
}

export interface GjcBindingOptions {
	broker: GjcBrokerPort;
	originKey: string;
	cwd: string;
	sessionDir: string;
	preset?: string;
	mcpDescriptor?: GjcMcpDescriptor;
	warn?: (event: string, fields: Record<string, unknown>) => void;
}

export interface GjcPointer {
	sessionId: string;
	epoch: number;
	/** The session already received the system preamble. */
	primed: boolean;
}

const codeOf = (error: unknown): string | undefined => (error instanceof GjcError ? error.code : undefined);

export class GjcBinding {
	readonly #options: GjcBindingOptions;
	readonly #pointerPath: string;
	readonly #mcpPath: string;
	#pointer: GjcPointer | undefined;

	constructor(options: GjcBindingOptions) {
		this.#options = options;
		this.#pointerPath = join(resolve(options.sessionDir), "gjc-session.json");
		this.#mcpPath = join(resolve(options.sessionDir), "host-mcp.json");
	}

	get pointer(): GjcPointer | undefined {
		return this.#pointer;
	}

	#read(): GjcPointer | undefined {
		if (!existsSync(this.#pointerPath)) return undefined;
		try {
			const value = recordOf(JSON.parse(readFileSync(this.#pointerPath, "utf8")));
			if (typeof value?.sessionId !== "string" || typeof value.epoch !== "number") return undefined;
			return { sessionId: value.sessionId, epoch: value.epoch, primed: value.primed === true };
		} catch {
			return undefined; // catch-ok: an unreadable pointer binds a fresh session
		}
	}

	#write(pointer: GjcPointer): void {
		this.#pointer = pointer;
		writeFileSync(this.#pointerPath, JSON.stringify(pointer), { mode: 0o600 });
	}

	markPrimed(): void {
		if (this.#pointer !== undefined && !this.#pointer.primed) this.#write({ ...this.#pointer, primed: true });
	}

	/** The MCP config file a new session is created with: the endpoint and its bearer token, owner-readable only. */
	#writeMcpConfig(): string | undefined {
		const mcp = this.#options.mcpDescriptor;
		if (mcp === undefined) return undefined;
		const headers = Object.fromEntries(mcp.headers.map((header) => [header.name, header.value]));
		const body = { mcpServers: { [mcp.name]: { type: mcp.type, url: mcp.url, headers } } };
		writeFileSync(this.#mcpPath, JSON.stringify(body), { mode: 0o600 });
		chmodSync(this.#mcpPath, 0o600);
		return this.#mcpPath;
	}

	async #create(epoch: number, mayRebind: boolean): Promise<void> {
		const { broker, originKey, cwd, preset } = this.#options;
		const mcpConfigPath = this.#writeMcpConfig();
		const key = createHash("sha256").update(originKey).digest("hex").slice(0, 16);
		try {
			const { sessionId } = await broker.createSession({
				idempotencyKey: `jabbu-${key}-e${epoch}`,
				cwd,
				...(preset === undefined ? {} : { preset }),
				...(mcpConfigPath === undefined ? {} : { mcpConfigPath }),
			});
			this.#write({ sessionId, epoch, primed: false });
		} catch (error) {
			const code = codeOf(error);
			if (!mayRebind || !isRebindableCode(code)) throw error;
			this.#options.warn?.("gjc.rebind", { origin: originKey, code, epoch: epoch + 1 });
			await this.#create(epoch + 1, false);
		}
	}

	/** Resumes the pointer's session; binds a new one when there is none or the broker no longer serves it. */
	async bind(): Promise<{ resumed: boolean }> {
		const pointer = this.#read();
		if (pointer === undefined) {
			await this.#create(0, true);
			return { resumed: false };
		}
		this.#pointer = pointer;
		try {
			const info = await this.#options.broker.inspectSession(pointer.sessionId);
			if (info === undefined) throw new GjcError("session gone", "endpoint_stale");
			if (!info.live) await this.#options.broker.resumeSession(pointer.sessionId);
			return { resumed: true };
		} catch (error) {
			const code = codeOf(error);
			if (isSessionGoneCode(code)) await this.#create(pointer.epoch + 1, true);
			else if (isRebindableCode(code)) await this.#create(pointer.epoch + 1, false);
			else throw error;
			return { resumed: false };
		}
	}

	/** `/new`: a session under the next epoch's key. */
	async fresh(): Promise<void> {
		await this.#create((this.#read()?.epoch ?? -1) + 1, true);
	}

	/** Binds the named session (a gjc session id) instead; `false` when it could not be resumed. */
	async switchTo(sessionId: string): Promise<boolean> {
		this.#write({ sessionId, epoch: this.#read()?.epoch ?? 0, primed: true });
		try {
			await this.bind();
		} catch (error) {
			this.#options.warn?.("gjc.switch_failed", { origin: this.#options.originKey, error: String(error) });
			return false;
		}
		return this.#pointer?.sessionId === sessionId;
	}

	/** Drops the MCP config file (it holds a bearer token). */
	cleanup(): void {
		rmSync(this.#mcpPath, { force: true });
	}
}
