import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { makeHome, type TestHome } from "./helpers/bot-home";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-settings-");
});
afterEach(() => {
	home.remove();
});

/** Rewrites config.json with `patch` merged over what makeHome wrote. */
function patchConfig(patch: Record<string, unknown>): void {
	const path = join(home.dir, "config.json");
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }), { mode: 0o600 });
}

/** `loadConfig` of the home with `patch` applied. */
function load(patch: Record<string, unknown>) {
	patchConfig(patch);
	return loadConfig(home.dir);
}

const nul = String.fromCharCode(0);

describe("model ids in gate and fallback settings", () => {
	const review = (model: string) => ({ taskAutoLand: { repos: ["/srv/repo"], review: { model } } });
	const loadReview = (model: string) => {
		patchConfig(review(model));
		return loadConfig(home.dir, { bootChecks: false });
	};

	test.each(["a b", `p/m${nul}`, "p/m\n", " p/m", "p/ m", "", "  ", "cursor/x"])(
		"taskAutoLand.review.model %p is refused",
		(model) => {
			expect(() => loadReview(model)).toThrow("field=taskAutoLand.review.model");
		},
	);

	test.each(["p/m", "local-y", "gemini-web/a/b", "anthropic/claude:high"])(
		"taskAutoLand.review.model %p still loads",
		(model) => {
			expect(loadReview(model).taskAutoLand?.review?.model).toBe(model);
		},
	);

	const pool = (fallbackModel: string) => ({ agent: "agy", agyAccounts: { dir: "/srv/pool", fallbackModel } });

	test.each(["a b/c d", "a/b c", "bare", "/x", "x/", `p/m${nul}`, ""])(
		"agyAccounts.fallbackModel %p is refused",
		(model) => {
			expect(() => load(pool(model))).toThrow("field=agyAccounts.fallbackModel");
		},
	);

	test.each(["p/m", "gemini-web/a/b"])("agyAccounts.fallbackModel %p still loads", (model) => {
		expect(load(pool(model)).agyAccounts?.fallbackModel).toBe(model);
	});
});

describe("peer and display names", () => {
	const discord = (extra: Record<string, unknown>) => ({
		channels: {
			discord: {
				ownerUserId: "100000000000000001",
				applicationId: "600000000000000000",
				botTokenFile: "secrets/discord-bot-token",
				...extra,
			},
		},
	});
	const peer = (name: string) => discord({ peerBots: [{ userId: "100000000000000002", name }] });
	const bad = ["   ", "a\nb", `a${nul}`, "a\tb"];

	test.each(bad)("peerBots[].name %p is refused", (name) => {
		expect(() => load(peer(name))).toThrow("field=channels.discord.peerBots.0.name");
	});

	test.each(bad)("displayName %p is refused", (name) => {
		expect(() => load(discord({ displayName: name }))).toThrow("field=channels.discord.displayName");
	});

	test("ordinary names, inner and outer spaces included, still load unchanged", () => {
		for (const name of ["a", "떡 봇", " padded ", "🤖"]) {
			expect(load(peer(name)).channels.discord?.peerBots?.[0]?.name).toBe(name);
			expect(load(discord({ displayName: name })).channels.discord?.displayName).toBe(name);
		}
	});
});
