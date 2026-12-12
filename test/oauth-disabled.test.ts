// `omp usage --json`의 disabledCredentials(OAuth 자격증명 비활성)를 프로바이더 단위로 1회만 알리는지 확인한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import {
	disabledProvidersOf,
	formatDisabledNotice,
	newlyDisabled,
	OAUTH_DISABLED_CURSOR,
	parseDisabledTold,
	withDisabledTold,
} from "../src/ops/oauth-disabled";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";

const NOW = Date.parse("2026-12-12T06:00:00Z");

describe("disabled-credential ledger", () => {
	test("reads a missing or corrupt ledger as the first look", () => {
		expect(parseDisabledTold(undefined)).toBeUndefined();
		expect(parseDisabledTold("")).toBeUndefined();
		expect(parseDisabledTold("x")).toBeUndefined();
		expect(parseDisabledTold("{}")).toBeUndefined();
		expect(parseDisabledTold("[]")).toEqual([]);
	});

	test("keeps only non-empty provider strings, deduped and sorted", () => {
		expect(parseDisabledTold('["zai","anthropic","zai","","  "]')).toEqual(["anthropic", "zai"]);
		expect(parseDisabledTold('["zai",1,null]')).toEqual(["zai"]);
	});

	test("counts each provider once and ignores the rest of a credential entry", () => {
		const providers = disabledProvidersOf({
			reports: [],
			disabledCredentials: [{ provider: " anthropic " }, { provider: "anthropic" }, { provider: "zai" }],
		});
		expect(providers).toEqual(["anthropic", "zai"]);
		expect(disabledProvidersOf({ reports: [] })).toEqual([]);
	});

	test("a provider is new only until the ledger records it", () => {
		expect(newlyDisabled([], ["anthropic"])).toEqual(["anthropic"]);
		expect(newlyDisabled(["anthropic"], ["anthropic", "zai"])).toEqual(["zai"]);
		expect(newlyDisabled(["anthropic", "zai"], ["zai"])).toEqual([]);
	});

	test("the next ledger keeps told providers that are still listed and drops the ones that left", () => {
		// anthropic stays told, zai is newly alerted, codex left the list: a later codex entry alerts again.
		expect(withDisabledTold(["anthropic", "codex"], ["anthropic", "zai"], ["zai"])).toEqual(["anthropic", "zai"]);
		// a post that failed keeps the provider out, so the next poll tells it again.
		expect(withDisabledTold(["anthropic"], ["anthropic", "zai"], [])).toEqual(["anthropic"]);
	});

	test("the notice names providers, not accounts", () => {
		const text = formatDisabledNotice(["anthropic", "someone-else"]);
		expect(text).toContain("Claude(anthropic)");
		expect(text).toContain("someone-else");
		expect(text).not.toContain("@");
	});
});

describe("DaemonQuotaGate disabled-credential alerts", () => {
	let home: TestHome;

	beforeEach(() => {
		home = makeHome("jabbu-oauth-disabled-");
	});

	afterEach(() => {
		home.remove();
	});

	/** Raw `omp usage --json` stdout with `providers` disabled; each entry also carries fields omp reports but we must not echo. */
	const usageStdout = (providers: readonly string[]): string =>
		JSON.stringify({
			reports: [{ provider: "anthropic", limits: [] }],
			...(providers.length === 0
				? {}
				: {
						disabledCredentials: providers.map((provider) => ({
							provider,
							identity: "owner@example.com",
							cause: "invalid_grant",
						})),
					}),
		});

	const runnerFor =
		(payload: () => string): ProcessRunner =>
		async () => ({ code: 0, timedOut: false, stdout: payload() });

	/** A live-config context with one fake Discord adapter that records what the owner would see. */
	const context = (store: Store, posts: string[], logs: string[], answer: { ok: boolean }): DaemonContext => {
		const clock = { now: () => NOW };
		const config: JabbuConfig = { ...home.config, quotaGate: { pollMinutes: 5 } };
		const adapter = {
			platform: "discord",
			postNotice: async (_channel: string, text: string): Promise<boolean> => {
				if (!answer.ok) return false;
				posts.push(text);
				return true;
			},
		};
		return {
			get options() {
				return { config };
			},
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			store,
			adapters: new Map([["discord", adapter]]),
		} as unknown as DaemonContext;
	};

	test("alerts once per new provider, stays quiet while it lasts, and alerts again after it clears and returns", async () => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		try {
			store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
			const posts: string[] = [];
			const logs: string[] = [];
			let providers = ["anthropic"];
			const gate = new DaemonQuotaGate(
				context(store, posts, logs, { ok: true }),
				runnerFor(() => usageStdout(providers)),
			);

			// First tick: the list may predate this daemon, so it is only recorded.
			await gate.pollNow();
			expect(posts).toEqual([]);
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic"]');
			expect(logs.some((line) => line.includes("oauth_disabled_first_suppressed"))).toBe(true);

			// Same list again: nothing new, nothing told.
			await gate.pollNow();
			expect(posts).toEqual([]);

			// A new provider appears: exactly one notice, naming the provider and no account identity.
			providers = ["anthropic", "zai"];
			await gate.pollNow();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain("ZAI(zai)");
			expect(posts[0]).not.toContain("owner@example.com");
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic","zai"]');

			// Still disabled on the next poll: no duplicate.
			await gate.pollNow();
			expect(posts).toHaveLength(1);

			// zai recovers and leaves the list: the ledger drops it without a notice.
			providers = ["anthropic"];
			await gate.pollNow();
			expect(posts).toHaveLength(1);
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic"]');

			// It breaks again: told a second time.
			providers = ["anthropic", "zai"];
			await gate.pollNow();
			expect(posts).toHaveLength(2);
			expect(posts[1]).toContain("ZAI(zai)");
		} finally {
			store.close();
		}
	});

	test("a notice that fails to post is retried on the next poll instead of being marked told", async () => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		try {
			store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
			const posts: string[] = [];
			const logs: string[] = [];
			const answer = { ok: false };
			let providers = ["anthropic"];
			const gate = new DaemonQuotaGate(
				context(store, posts, logs, answer),
				runnerFor(() => usageStdout(providers)),
			);
			await gate.pollNow();
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic"]');

			providers = ["anthropic", "zai"];
			await gate.pollNow();
			expect(posts).toEqual([]);
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic"]');
			expect(logs.some((line) => line.includes("oauth_disabled_notice_failed"))).toBe(true);

			answer.ok = true;
			await gate.pollNow();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain("ZAI(zai)");
			expect(store.getCursor(OAUTH_DISABLED_CURSOR)).toBe('["anthropic","zai"]');
		} finally {
			store.close();
		}
	});
});
