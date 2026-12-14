import { describe, expect, test } from "bun:test";
import type { AgentKind, JabbuConfig } from "../src/config";
import { readBotUsageSummary } from "../src/daemon/bot-driver";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { getRuntime, runtimeHasHostTools } from "../src/daemon/runtime";

function stubConfig(overrides: Partial<JabbuConfig> = {}): JabbuConfig {
	return {
		homeDir: "/tmp/jabbu-rt-test",
		configPath: "/tmp/jabbu-rt-test/config.json",
		workspaceDir: "/tmp/jabbu-rt-test/workspace",
		ompExecutable: "/usr/bin/omp",
		channels: {},
		timezone: "Asia/Seoul",
		...overrides,
	} as JabbuConfig;
}

function ctxOf(overrides: Partial<JabbuConfig>): DaemonContext {
	return { options: { config: stubConfig(overrides) } } as DaemonContext;
}

describe("AgentRuntime registry", () => {
	test("routes undefined/omp/agy to their runtimes with expected capabilities", () => {
		const def = getRuntime(undefined);
		const omp = getRuntime("omp");
		const agy = getRuntime("agy");
		expect(def).toBe(omp);
		expect(omp.kind).toBe("omp");
		expect(omp.capabilities).toEqual({
			hostTools: true,
			hostMcp: false,
			ownerDialogs: true,
			usageMetering: true,
		});
		expect(agy.kind).toBe("agy");
		expect(agy.capabilities).toEqual({
			hostTools: true,
			hostMcp: true,
			ownerDialogs: false,
			usageMetering: false,
		});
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

	test("preserves effectiveProviderOfOrigin behavior for omp and agy", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "agy/gemini-3" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "anthropic/claude-x" }), "discord/dm/1")).toBe(
			"anthropic",
		);
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "omp", model: "openai/gpt-5" }), "discord/dm/1")).toBe("openai");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "omp" }), "discord/dm/1")).toBeUndefined();
	});

	test("readBotUsageSummary reports agy as unmetered", async () => {
		const summary = await readBotUsageSummary(stubConfig({ agent: "agy" }), "/tmp/s/e1", "/tmp/s");
		expect(summary).toBe("agy 세션은 집계하지 않습니다");
	});
});
