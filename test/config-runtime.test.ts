import { describe, expect, test } from "bun:test";
import { runtimeOf } from "../src/config-runtime";
import { getRuntime } from "../src/daemon/runtime";

describe("runtime config", () => {
	test("absent stays absent; gjc keys parse", () => {
		expect(runtimeOf("c.json", undefined)).toBeUndefined();
		expect(runtimeOf("c.json", {})).toEqual({});
		expect(runtimeOf("c.json", { gjc: { executable: "/usr/bin/gjc" } })).toEqual({
			gjc: { executable: "/usr/bin/gjc" },
		});
	});

	test("unknown keys, relative paths and wrong types are refused", () => {
		expect(() => runtimeOf("c.json", { other: {} })).toThrow();
		expect(() => runtimeOf("c.json", { gjc: { preset: "fast", terminateHostOnStop: true } })).toThrow();
		expect(() => runtimeOf("c.json", { gjc: { executable: "gjc" } })).toThrow();
		expect(() => runtimeOf("c.json", { gjc: { agentDir: "relative/dir" } })).toThrow();
		expect(() => runtimeOf("c.json", [])).toThrow();
	});

	test("the registry routes gjc and keeps its capabilities", () => {
		const runtime = getRuntime("gjc");
		expect(runtime.kind).toBe("gjc");
		expect(runtime.capabilities).toEqual({ hostTools: true, hostMcp: true, ownerDialogs: false, usageMetering: false });
		expect(runtime.resolveDefaultProvider(undefined)).toBe("gjc");
	});
});
