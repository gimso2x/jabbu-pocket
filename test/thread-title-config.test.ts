// `threadTitle` 설정 검증: 키 없음·기본값·통과·오류(모르는 키·타입·범위). 실제 홈 대신 임시 홈을 만든다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { RESTART_FIELDS } from "../src/daemon/reload";

const OWNER_ID = "123456789012345678"; // gitleaks:allow (fake snowflake)
const APP_ID = "234567890123456789"; // gitleaks:allow (fake snowflake)
// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
const TOKEN = ["TEST", "discord", "token"].join("-");

let home: string;

function writeConfig(overrides: Record<string, unknown>): void {
	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			schemaVersion: 1,
			channels: { discord: { ownerUserId: OWNER_ID, botTokenFile: "secrets/discord.token", applicationId: APP_ID } },
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: "workspace",
			...overrides,
		}),
	);
}

function catchError(fn: () => unknown): ConfigError {
	try {
		fn();
	} catch (e) {
		if (e instanceof ConfigError) return e;
		throw e;
	}
	throw new Error("expected ConfigError");
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-title-cfg-"));
	chmodSync(home, 0o700);
	mkdirSync(join(home, "secrets"), { mode: 0o700 });
	const tokenPath = join(home, "secrets/discord.token");
	writeFileSync(tokenPath, `${TOKEN}\n`);
	chmodSync(tokenPath, 0o600);
	writeConfig({});
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("threadTitle config", () => {
	test("absent leaves it unset (an existing file loads as before)", () => {
		expect("threadTitle" in loadConfig(home)).toBe(false);
	});

	test("an empty block means enabled with the default timeout", () => {
		writeConfig({ threadTitle: {} });
		expect(loadConfig(home).threadTitle).toEqual({ enabled: true, timeoutMs: 5_000 });
	});

	test("enabled, model and timeout pass through", () => {
		writeConfig({ threadTitle: { enabled: false, model: "anthropic/claude", timeoutMs: 12_000 } });
		expect(loadConfig(home).threadTitle).toEqual({ enabled: false, model: "anthropic/claude", timeoutMs: 12_000 });
	});

	test("an unknown key is refused by name", () => {
		writeConfig({ threadTitle: { bogus: 1 } });
		expect(catchError(() => loadConfig(home)).message).toContain("field=threadTitle.bogus");
	});

	test("a wrong type is refused", () => {
		writeConfig({ threadTitle: { enabled: "yes" } });
		expect(catchError(() => loadConfig(home)).message).toContain("field=threadTitle.enabled");
		writeConfig({ threadTitle: { model: "" } });
		expect(catchError(() => loadConfig(home)).message).toContain("field=threadTitle.model");
	});

	test("a timeout outside 1..15000 ms is refused", () => {
		for (const timeoutMs of [0, -1, 15_001, 1.5]) {
			writeConfig({ threadTitle: { timeoutMs } });
			expect(catchError(() => loadConfig(home)).message).toContain("field=timeoutMs");
		}
	});

	test("no warning is left for the new key, and it is restart-bound", () => {
		writeConfig({ threadTitle: { timeoutMs: 3_000 } });
		const cfg = loadConfig(home);
		expect(cfg.warnings ?? []).toEqual([]);
		expect(RESTART_FIELDS).toContain("threadTitle");
	});
});
