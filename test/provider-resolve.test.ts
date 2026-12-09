// 프로바이더 해석: agy 기본값과 모델 접두 해석.
import { describe, expect, test } from "bun:test";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";

describe("effectiveProviderOfOrigin", () => {
	const ctxOf = (config: Record<string, unknown>): DaemonContext =>
		({
			options: { config },
			store: undefined,
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
		}) as unknown as DaemonContext;

	test("agy agent defaults to agy unless an explicit non-agy model is set", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "agy/gemini-3" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "anthropic/claude-x" }), "discord/dm/1")).toBe(
			"anthropic",
		);
	});

	test("a non-agy agent resolves the plain provider and stays undefined without a model", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ model: "openai/gpt-5" }), "discord/dm/1")).toBe("openai");
		expect(effectiveProviderOfOrigin(ctxOf({}), "discord/dm/1")).toBeUndefined();
	});
});
