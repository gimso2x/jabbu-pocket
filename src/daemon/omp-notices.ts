// What the owner hears about omp: a version that changed since the last start (its connection checked once, without a
// model call) and the errors of omp extensions.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { oneLine } from "../channel/text";
import type { Logger } from "../log";
import { buildChildEnv } from "../omp/env";
import { OmpRpcClient } from "../omp/rpc-client";
import { errorText } from "../omp/rpc-frames";
import { buildRpcArgs } from "../omp/rpc-helpers";
import type { StandbyRecipe } from "../omp/standby";
import { redact } from "../redact";

/** A check of a changed omp that has not connected by now has failed. */
export const OMP_CHECK_TIMEOUT_MS = 60_000;

/** At most this many kinds of extension error (file and event) are told; a further new kind is only logged. */
export const EXTENSION_ERROR_KINDS_MAX = 100;

export interface OmpVersionCheck {
	from: string;
	to: string;
	/** What a conversation's child starts from, `cwd` standing in for the conversation's folder. */
	options: (cwd: string) => StandbyRecipe["options"];
	timeoutMs?: number;
}

/** Posts to the owner's notice conversation; `false` when it did not get there. */
type Post = (text: string) => Promise<boolean>;

export class OmpNotices {
	readonly #log: Logger;
	readonly #check: OmpVersionCheck | undefined;
	readonly #told = new Set<string>();
	/** The daemon's poster once it is up; `undefined` when it stops without having been. */
	readonly #poster = Promise.withResolvers<Post | undefined>();
	readonly #stop = new AbortController();
	#checking: Promise<void> | undefined;

	constructor(log: Logger, check?: OmpVersionCheck) {
		this.#log = log;
		this.#check = check;
	}

	/** The daemon is up: notices go out through `post`, and a changed version is checked in the background. */
	ready(post: Post): void {
		if (this.#stop.signal.aborted) return;
		this.#poster.resolve(post);
		if (this.#check !== undefined) this.#checking = this.#runCheck(this.#check);
	}

	/** The daemon is stopping: resolves once a running check's child and folder are gone. */
	close(): Promise<void> {
		this.#stop.abort();
		this.#poster.resolve(undefined);
		return this.#checking ?? Promise.resolve();
	}

	/** One `extension_error` frame of any omp child: always logged, told once per extension file and event. */
	readonly extensionError = (frame: Record<string, unknown>): void => {
		const known = (value: unknown, max: number): string | undefined =>
			typeof value === "string" && value !== "" ? oneLine(redact(value), max) : undefined;
		const extension = known(frame.extensionPath, 300);
		const event = known(frame.event, 80);
		const error = known(frame.error, 300);
		this.#log.warn("omp_extension_error", { extension, event, error });
		const file = extension === undefined ? undefined : basename(extension);
		const kind = `${file}\n${event}`;
		if (this.#told.has(kind) || this.#told.size >= EXTENSION_ERROR_KINDS_MAX) return;
		this.#told.add(kind);
		const text =
			`⚠️ omp 확장 오류: \`${file ?? "알 수 없는 확장"}\`, 이벤트 \`${event ?? "알 수 없음"}\`` +
			`${error === undefined ? "" : `\n${error}`}\n` +
			"같은 확장·이벤트의 오류는 재시작 전까지 다시 알리지 않습니다. 로그 이벤트 `omp_extension_error`";
		void this.#post(text).then((posted) => {
			if (!posted) this.#told.delete(kind);
		});
	};

	async #post(text: string): Promise<boolean> {
		const post = await this.#poster.promise;
		if (post === undefined || this.#stop.signal.aborted) return false;
		let posted = false;
		try {
			posted = await post(text);
		} catch (error) {
			this.#log.warn("omp_notice_failed", { error: errorText(error) });
			return false;
		}
		if (!posted) this.#log.warn("omp_notice_failed", { error: "not posted" });
		return posted;
	}

	async #runCheck(check: OmpVersionCheck): Promise<void> {
		const { from, to } = check;
		this.#log.info("omp_check_started", { from, to });
		const changed = `omp가 ${from} → ${to}(으)로 바뀌었`;
		let text: string;
		try {
			await this.#connect(check);
			this.#log.info("omp_check_passed", { from, to });
			text = `✅ ${changed}고 연결을 확인했습니다.`;
		} catch (error) {
			if (this.#stop.signal.aborted) return;
			const reason = oneLine(redact(errorText(error)), 300);
			this.#log.warn("omp_check_failed", { from, to, error: reason });
			text = `⚠️ ${changed}는데 연결 확인에 실패했습니다: ${reason}\n\`jabbu-pocket omp trial\`로 확인하세요.`;
		}
		// Not awaited: stopping the daemon must not wait for the chat platform.
		void this.#post(text);
	}

	/**
	 * Starts one child up to its negotiated ready and stops it: the real home, settings and extensions, only the
	 * working and session folders throwaway. The client is used directly, since its `stop()` also ends a start.
	 */
	async #connect({ options, timeoutMs = OMP_CHECK_TIMEOUT_MS }: OmpVersionCheck): Promise<void> {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-omp-check-"));
		try {
			const cwd = join(dir, "cwd");
			const sessionDir = join(dir, "session");
			for (const path of [cwd, sessionDir]) mkdirSync(path);
			const recipe = options(cwd);
			const client = new OmpRpcClient({
				executable: recipe.ompExecutable,
				args: buildRpcArgs({ ...recipe, sessionDir }, false),
				cwd,
				env: buildChildEnv(recipe.env, recipe.baseEnv),
				...(recipe.spawn === undefined ? {} : { spawn: recipe.spawn }),
			});
			client.observe({ onExtensionError: this.extensionError });
			const cut = Promise.withResolvers<never>();
			const timer = setTimeout(
				() => cut.reject(new Error(`omp did not connect within ${timeoutMs / 1000}s`)),
				timeoutMs,
			);
			const onStop = () => cut.reject(new Error("daemon stopping"));
			this.#stop.signal.addEventListener("abort", onStop, { once: true });
			const started = client.start();
			try {
				await Promise.race([started, cut.promise]);
			} finally {
				clearTimeout(timer);
				this.#stop.signal.removeEventListener("abort", onStop);
				await client.stop();
				await Promise.allSettled([started]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
