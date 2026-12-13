import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { type JabbuConfig, loadConfig } from "../src/config";
import { enabledRoutineNames, routinesOf } from "../src/config-routines";
import { asRecord, ConfigError } from "../src/config-validate";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { makeHome } from "./helpers/bot-home";

const CONFIG_PATH = "/tmp/jabbu-config.json";

/** `routinesOf`가 이 블록을 `config_invalid`와 `routines.<이름>.<키>` 필드로 거부해야 한다. */
function rejected(value: unknown, field: string): void {
	let error: unknown;
	try {
		routinesOf(CONFIG_PATH, value);
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof ConfigError)) throw new Error(`routinesOf accepted ${JSON.stringify(value)}`);
	expect(error.code).toBe("config_invalid");
	expect(error.message).toContain(`field=${field}`);
}

describe("routinesOf", () => {
	test("빈 블록은 {}, 없는 값은 undefined, enabled 기본 true", () => {
		expect(routinesOf(CONFIG_PATH, undefined)).toBeUndefined();
		expect(routinesOf(CONFIG_PATH, {})).toEqual({});
		const parsed = routinesOf(CONFIG_PATH, { ownerDistill: {}, selfRetro: { enabled: false } });
		expect(parsed?.ownerDistill).toEqual({ enabled: true, cron: "15 23 * * *" });
		expect(parsed?.selfRetro?.enabled).toBe(false);
		expect(enabledRoutineNames(parsed)).toEqual(["ownerDistill"]);
		expect(enabledRoutineNames(undefined)).toEqual([]);
	});

	test("selfRetro는 hours를 받고 기본 cron·enabled true를 붙인다", () => {
		const parsed = routinesOf(CONFIG_PATH, { selfRetro: { hours: 6 } });
		expect(parsed?.selfRetro).toEqual({ enabled: true, cron: "30 23 * * *", hours: 6 });
	});

	test("잘못된 키·cron·id·thinking·범위는 routines.<이름>.<키>로 거부한다", () => {
		rejected("nope", "routines");
		rejected({ bogus: {} }, "routines.bogus");
		rejected({ ownerDistill: { bogus: 1 } }, "routines.ownerDistill.bogus");
		rejected({ ownerDistill: { cron: "61 * * * *" } }, "routines.ownerDistill.cron");
		rejected({ selfRetro: { channel: "abc" } }, "routines.selfRetro.channel");
		rejected({ selfRetro: { thinking: "huge" } }, "routines.selfRetro.thinking");
		rejected({ ownerDistill: { hours: 0 } }, "routines.ownerDistill.hours");
		rejected({ selfRetro: { hours: 0 } }, "routines.selfRetro.hours");
		rejected({ memoryAudit: { keepSnapshots: 0 } }, "routines.memoryAudit.keepSnapshots");
	});
});

describe("config.routines", () => {
	test("loadConfig가 블록을 파싱하고 live reload가 잡는다", () => {
		const home = makeHome("jabbu-routines-");
		try {
			const raw = asRecord(JSON.parse(readFileSync(home.config.configPath, "utf8")));
			if (raw === undefined) throw new Error("config.json is not an object");
			writeFileSync(
				home.config.configPath,
				JSON.stringify({
					...raw,
					routines: { ownerDistill: { hours: 12 }, selfRetro: { enabled: false, repos: ["/repo"] } },
				}),
				{ mode: 0o600 },
			);
			const config = loadConfig(home.dir, { checkTokens: false });
			expect(config.routines?.ownerDistill).toEqual({ enabled: true, cron: "15 23 * * *", hours: 12 });
			expect(enabledRoutineNames(config.routines)).toEqual(["ownerDistill"]);
			expect(LIVE_FIELDS as readonly string[]).toContain("routines");
			const current = { timezone: "UTC" } as unknown as JabbuConfig;
			expect(planReload(current, { ...current, routines: config.routines }).changed).toEqual(["routines"]);
		} finally {
			home.remove();
		}
	});
});
