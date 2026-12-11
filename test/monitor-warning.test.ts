import { describe, expect, test } from "bun:test";
import { turnWarningNotice } from "../src/monitors/monitor-warning";
import { OWNER_DM } from "./helpers/bot-home";

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;

describe("turnWarningNotice", () => {
	const names: Record<string, string> = { m1: "아침 점검" };
	const nameOf = (id: string): string | undefined => names[id];

	test("a conversation warning of either kind is posted as its text", () => {
		for (const kind of ["cost", "model"] as const) {
			expect(turnWarningNotice({ originKey: DM_ORIGIN, text: "w", kind }, nameOf)).toBe("w");
		}
	});

	test("a monitor's cost warning is not posted (it would repeat on every fire)", () => {
		expect(turnWarningNotice({ originKey: "monitor/m1", text: "w", kind: "cost" }, nameOf)).toBeUndefined();
	});

	test("a monitor's model warning is posted with the monitor's name, id and its update command", () => {
		const text = turnWarningNotice({ originKey: "monitor/m1", text: "w", kind: "model" }, nameOf);
		expect(text?.startsWith("[모니터 아침 점검 (m1)] w\n")).toBe(true);
		expect(text).toContain("jabbu-pocket monitors update m1 --json");
	});

	test("a removed monitor's model warning still names its id", () => {
		const text = turnWarningNotice({ originKey: "monitor/gone", text: "w", kind: "model" }, nameOf);
		expect(text?.startsWith("[모니터 gone] w\n")).toBe(true);
	});
});
