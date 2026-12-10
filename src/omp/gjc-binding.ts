// Which gjc SDK session an origin talks to. A session lives as long as the driver that created it: gjc does not revive
// a stopped session for a caller without master authority (`session.resume` answers `authorization_denied`), so a
// driver start ends the previous session's host and creates the next one under the next epoch's idempotency key. A
// condemned key is rebound to the following epoch at most once. Errors are judged by their structured code only.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import type { GjcBroker, GjcMcpServer, TerminateOutcome } from "./gjc-broker";
import { GjcError, isRebindableCode } from "./gjc-contract";

export type GjcBrokerPort = Pick<GjcBroker, "createSession" | "spawnRelay" | "terminateHost">;

export interface GjcBindingOptions {
	broker: GjcBrokerPort;
	originKey: string;
	cwd: string;
	sessionDir: string;
	/** `provider/id` the session starts on; unset = gjc's own default. */
	modelId?: string;
	/** HTTP MCP servers created with the session (the daemon's `jabbu_*` host tools). */
	mcpServers?: readonly GjcMcpServer[];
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
	#pointer: GjcPointer | undefined;

	constructor(options: GjcBindingOptions) {
		this.#options = options;
		this.#pointerPath = join(resolve(options.sessionDir), "gjc-session.json");
	}

	get pointer(): GjcPointer | undefined {
		return this.#pointer;
	}

	#read(): GjcPointer | undefined {
		if (!existsSync(this.#pointerPath)) return undefined;
		try {
			const value = JSON.parse(readFileSync(this.#pointerPath, "utf8")) as Partial<GjcPointer> | null;
			if (typeof value?.sessionId !== "string" || typeof value.epoch !== "number") return undefined;
			return { sessionId: value.sessionId, epoch: value.epoch, primed: value.primed === true };
		} catch {
			return undefined; // catch-ok: an unreadable pointer binds a fresh session
		}
	}

	#write(pointer: GjcPointer): void {
		this.#pointer = pointer;
		writeFileAtomic(this.#pointerPath, JSON.stringify(pointer), { mode: 0o600 });
	}

	markPrimed(): void {
		if (this.#pointer !== undefined && !this.#pointer.primed) this.#write({ ...this.#pointer, primed: true });
	}

	#idempotencyKey(epoch: number): string {
		const origin = createHash("sha256").update(this.#options.originKey).digest("hex").slice(0, 16);
		return `jabbu-${origin}-e${epoch}`;
	}

	async #create(epoch: number, mayRebind: boolean): Promise<void> {
		const { broker, cwd, modelId, mcpServers } = this.#options;
		try {
			const { sessionId } = await broker.createSession({
				idempotencyKey: this.#idempotencyKey(epoch),
				cwd,
				...(modelId === undefined ? {} : { modelId }),
				...(mcpServers === undefined || mcpServers.length === 0 ? {} : { mcpServers }),
			});
			this.#write({ sessionId, epoch, primed: false });
		} catch (error) {
			const code = codeOf(error);
			if (!mayRebind || !isRebindableCode(code)) throw error;
			this.#options.warn?.("gjc.rebind", { origin: this.#options.originKey, code, epoch: epoch + 1 });
			await this.#create(epoch + 1, false);
		}
	}

	/**
	 * Binds a new session for this driver, ending the previous one's host first (its MCP token is gone with the driver
	 * that created it, so it could not be reused even where still live). `replaced`: an earlier session existed, so the
	 * caller seeds the first prompt with the conversation's rotation context.
	 */
	async bind(): Promise<{ replaced: boolean }> {
		const previous = this.#pointer ?? this.#read();
		if (previous !== undefined) await this.#retire(previous.sessionId);
		await this.#create(previous === undefined ? 0 : previous.epoch + 1, true);
		return { replaced: previous !== undefined };
	}

	/** `stop()`: ends this session's host; the session itself stays recorded in the broker, dead. */
	async retire(): Promise<TerminateOutcome> {
		const sessionId = this.#pointer?.sessionId;
		return sessionId === undefined ? "already_gone" : this.#retire(sessionId);
	}

	async #retire(sessionId: string): Promise<TerminateOutcome> {
		try {
			return await this.#options.broker.terminateHost(sessionId);
		} catch (error) {
			this.#options.warn?.("gjc.host_terminate_failed", { origin: this.#options.originKey, error: String(error) });
			return "refused";
		}
	}
}
