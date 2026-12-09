// A steady met script check must not log `monitor_script fired=true` every interval: for `fire: "edge"` with
// the state already `met`, nothing is claimed, so there is nothing to log — the same steady-state rule the code
// already applies to quiet unmet checks. A `fire: "every"` met check always claims, so it still logs each time.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const MINUTE = 60_000;

let rig: MonitorRig;
beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitors-script-log-");
});
afterEach(() => rig.cleanup());

const scriptLines = (monitorId: string): string[] =>
	rig.logLines.filter((line) => line.includes("event=monitor_script ") && line.includes(`monitor=${monitorId} `));

describe("monitors: steady met script checks", () => {
	test.each([
		{ name: "an edge check that stays met logs its first fire once and then stays quiet", fire: "edge", logged: 1 },
		{ name: "an every check that stays met logs — and claims — on every interval", fire: "every", logged: 3 },
	] as const)("$name", async ({ fire, logged }) => {
		const { store, clock } = rig;
		const script = rig.writeScript("met.sh", "#!/bin/sh\nexit 0\n");
		const monitor = store.monitors.addMonitor({
			name: fire,
			trigger: { kind: "script", command: [script], intervalMs: MINUTE, fire },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		for (let i = 0; i < 3; i++) {
			clock.advance(MINUTE);
			await rig.tick();
		}
		expect(scriptLines(monitor.id)).toHaveLength(logged);
		expect(scriptLines(monitor.id).every((line) => line.includes("fired=true"))).toBe(true);
		expect(store.monitors.listEvents()).toHaveLength(logged);
	});
});
