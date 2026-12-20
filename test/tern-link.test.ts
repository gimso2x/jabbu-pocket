import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTernOmpLink, parseTernOmpQuery, ternOpenUrl } from "../src/channel/tern-link";
import type { DeliveryItem, DeliverySource } from "../src/channel/types";
import { type JabbuConfig, loadConfig } from "../src/config";
import { ternOf } from "../src/config-validate";
import { openBotStore } from "../src/core/origin";
import { deliverySources } from "../src/daemon/daemon-delivery-sources";
import type { DaemonStore } from "../src/daemon/daemon-store";
import { renderDiscordMessages } from "../src/discord/messages";
import { DISCORD_PART_LIMIT, withTernLink } from "../src/discord/parts";
import type { Store } from "../src/store/db";
import { makeHome, OWNER } from "./helpers/bot-home";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("config.tern", () => {
	test("loads host and linkInFooter, rejecting invalid fields", () => {
		const home = makeHome("jabbu-tern-cfg-");
		try {
			const path = join(home.dir, "config.json");
			const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			writeFileSync(path, JSON.stringify({ ...base, tern: { host: "devbox", linkInFooter: true } }), {
				mode: 0o600,
			});
			expect(loadConfig(home.dir).tern).toEqual({ host: "devbox", linkInFooter: true });
			for (const [tern, field] of [
				[{ host: "bad host" }, "tern.host"],
				[{ host: "" }, "tern.host"],
				[{ linkInFooter: "yes" }, "tern.linkInFooter"],
				[{ extra: true }, "tern.extra"],
			] as const) {
				writeFileSync(path, JSON.stringify({ ...base, tern }), { mode: 0o600 });
				expect(() => loadConfig(home.dir)).toThrow(field);
			}
			writeFileSync(path, JSON.stringify({ ...base, tern: "on" }), { mode: 0o600 });
			expect(() => loadConfig(home.dir)).toThrow("tern");
		} finally {
			home.remove();
		}
	});

	test("ternOf handles absent, empty and invalid values", () => {
		const configPath = "/home/bot/config.json";
		expect(ternOf(configPath, undefined)).toBeUndefined();
		expect(ternOf(configPath, {})).toEqual({});
		expect(ternOf(configPath, { host: "wsl" })).toEqual({ host: "wsl" });
		expect(ternOf(configPath, { linkInFooter: false })).toEqual({ linkInFooter: false });
		expect(() => ternOf(configPath, { host: "a\tb" })).toThrow("tern.host");
		expect(() => ternOf(configPath, { host: 3 })).toThrow("tern.host");
		expect(() => ternOf(configPath, [])).toThrow("tern");
	});
});

describe("buildTernOmpLink", () => {
	test("builds v1 links only for absolute .jsonl session files", () => {
		expect(buildTernOmpLink({ sessionFile: "session.jsonl" })).toBeUndefined();
		expect(buildTernOmpLink({ sessionFile: "/tmp/session.txt" })).toBeUndefined();
		expect(buildTernOmpLink({ sessionFile: "/tmp/session.jsonl", pane: -1 })).toBeUndefined();
		expect(buildTernOmpLink({ sessionFile: "/tmp/session.jsonl", pane: 1.5 })).toBeUndefined();
		expect(buildTernOmpLink({ sessionFile: "/tmp/a_b.jsonl" })).toBe(
			"tern://omp?v=1&pane=0&session=%2Ftmp%2Fa_b.jsonl",
		);
		expect(buildTernOmpLink({ sessionFile: "/tmp/a_b.jsonl", pane: 12, host: "wsl" })).toBe(
			"tern://omp?v=1&pane=12&session=%2Ftmp%2Fa_b.jsonl&host=wsl",
		);
		expect(buildTernOmpLink({ sessionFile: "/tmp/a_b.jsonl", host: "  " })).toBe(
			"tern://omp?v=1&pane=0&session=%2Ftmp%2Fa_b.jsonl",
		);
	});
});

describe("renderDiscordMessages tern link", () => {
	const shortLink = buildTernOmpLink({ sessionFile: "/a.jsonl" }) ?? "";
	const link = buildTernOmpLink({ sessionFile: "/tmp/session_under_score.jsonl", host: "devbox" }) ?? "";

	test("appends an inline-code link to the last part after the footer, keeping underscores safe", () => {
		expect(link).toContain("session_under_score.jsonl");
		const body = "가".repeat(DISCORD_PART_LIMIT + 5);
		const baseline = renderDiscordMessages(body, false, "✅ 00:05");
		const parts = renderDiscordMessages(body, false, "✅ 00:05", link);
		expect(parts.length).toBe(baseline.length);
		expect(parts.length).toBe(2);
		expect(parts[0]?.content).not.toContain("tern://omp");
		expect(parts[1]?.content.endsWith(`\n_✅ 00:05_\n-# \`${link}\``)).toBe(true);
		expect(parts[1]?.content.split("\n").some((line) => line === `-# \`${link}\``)).toBe(true);
	});

	test("skips a link that would exceed 2000 characters, keeping the part count", () => {
		const body = "가".repeat(DISCORD_PART_LIMIT);
		const noLink = renderDiscordMessages(body, true);
		expect(noLink.length).toBe(1);
		const withShort = renderDiscordMessages(body, true, undefined, shortLink);
		expect(withShort.length).toBe(noLink.length);
		expect(withShort[0]?.content).toBe(`${noLink[0]?.content ?? ""}\n-# \`${shortLink}\``);
		expect(withShort[0]?.content.length).toBeLessThanOrEqual(2000);
		const longLink = buildTernOmpLink({ sessionFile: `/tmp/${"s".repeat(120)}.jsonl`, host: "devbox" }) ?? "";
		const withLong = renderDiscordMessages(body, true, undefined, longLink);
		expect(withLong.length).toBe(noLink.length);
		expect(withLong[0]?.content).toBe(noLink[0]?.content);
		expect((noLink[0]?.content.length ?? 0) + `\n-# \`${longLink}\``.length).toBeGreaterThan(2000);
	});

	test("leaves content unchanged without a tern link", () => {
		const baseline = renderDiscordMessages("답변", false, "✅ 00:05");
		expect(renderDiscordMessages("답변", false, "✅ 00:05", undefined)).toEqual(baseline);
		expect(renderDiscordMessages("답변", false, "✅ 00:05", "")).toEqual(baseline);
	});
});

describe("deliverySources ternLink", () => {
	const tempDir = useTempDirs();
	const clock = { now: () => 1_000_000 };
	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD_REF = "300000000000000001:400000000000000001";
	let store: Store;
	let sessionDir: string;
	let sessionFile: string;

	beforeEach(() => {
		store = openBotStore(join(tempDir("jabbu-tern-store-"), "jabbu.db"), clock);
		sessionDir = tempDir("jabbu-tern-sessions-");
		sessionFile = join(sessionDir, "session_under_score.jsonl");
		writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n');
		store.ensureOrigin(CHANNEL, sessionDir);
	});

	afterEach(() => {
		store.close();
	});

	const configOf = (over: Record<string, unknown> = {}): JabbuConfig =>
		({ channels: { discord: { ownerUserId: OWNER } }, ...over }) as unknown as JabbuConfig;

	const claimOne = (source: DeliverySource): DeliveryItem => {
		const [row] = source.claimDue() as DeliveryItem[];
		if (row === undefined) throw new Error("expected a due delivery");
		store.confirmDelivery(row.deliveryId);
		return row;
	};

	const answer = (source: DeliverySource, opRef: string, originKey = CHANNEL): DeliveryItem => {
		store.recordAnswer({ originKey, opRef, threadRef: THREAD_REF, parts: ["답변"] });
		return claimOne(source);
	};

	test("attaches a link only for normal completed omp answers and follows a live config getter", () => {
		let config = configOf({ tern: { host: "devbox", linkInFooter: true } });
		const source = deliverySources(
			store as unknown as DaemonStore,
			() => config,
			() => {},
		)("discord");

		const first = answer(source, "op-1");
		expect(first.ternLink).toBe(buildTernOmpLink({ sessionFile, host: "devbox" }));
		expect(first.ternLink).toContain("session_under_score.jsonl");

		config = configOf({ tern: { host: "devbox", linkInFooter: false } });
		expect(answer(source, "op-2").ternLink).toBeUndefined();

		config = configOf({ agent: "agy", tern: { host: "devbox", linkInFooter: true } });
		expect(answer(source, "op-3").ternLink).toBeUndefined();

		config = configOf({ tern: { linkInFooter: true } });
		expect(answer(source, "op-4").ternLink).toBe(buildTernOmpLink({ sessionFile }));

		store.recordAnswer({ originKey: CHANNEL, opRef: "op-5:interim:0", threadRef: THREAD_REF, parts: ["중간"] });
		expect(claimOne(source).ternLink).toBeUndefined();

		const pinned = join(sessionDir, "pinned.jsonl");
		writeFileSync(pinned, '{"type":"session","id":"s2"}\n');
		store.pinSessionFile(CHANNEL, pinned);
		config = configOf({ tern: { host: "devbox", linkInFooter: true } });
		expect(answer(source, "op-6").ternLink).toBe(buildTernOmpLink({ sessionFile: pinned, host: "devbox" }));

		const lane = "jabbu/work/L-20261220-1";
		store.ensureOrigin(lane, sessionDir);
		expect(answer(source, "op-7", lane).ternLink).toBeUndefined();
	});

	test("accepts a direct config object", () => {
		const source = deliverySources(
			store as unknown as DaemonStore,
			configOf({ tern: { host: "wsl", linkInFooter: true } }),
			() => {},
		)("discord");
		expect(answer(source, "op-direct").ternLink).toBe(buildTernOmpLink({ sessionFile, host: "wsl" }));
	});
});

describe("buildTernOmpLink hardening", () => {
	test("rejects unsafe session files and hosts, accepting a 4096-char session", () => {
		for (const sessionFile of [
			"/tmp/../x.jsonl",
			"/tmp/a\rb.jsonl",
			"/tmp/a\nb.jsonl",
			"/tmp/a\0b.jsonl",
			`/${"a".repeat(4091)}.jsonl`,
		]) {
			expect(buildTernOmpLink({ sessionFile })).toBeUndefined();
		}
		const exact = `/${"a".repeat(4089)}.jsonl`;
		expect(exact.length).toBe(4096);
		expect(buildTernOmpLink({ sessionFile: exact })).toBeDefined();
		for (const host of ["-oX", "dev box", "dev\tbox", "dev\0box"]) {
			expect(buildTernOmpLink({ sessionFile: "/tmp/s.jsonl", host })).toBeUndefined();
		}
	});
});

describe("parseTernOmpQuery", () => {
	const parse = (query: string) => parseTernOmpQuery(new URLSearchParams(query));

	test("accepts canonical queries", () => {
		expect(parse("v=1&pane=0&session=%2Fx%2Fs.jsonl&host=devbox")).toEqual({
			sessionFile: "/x/s.jsonl",
			pane: 0,
			host: "devbox",
		});
		expect(parse("v=1&pane=0&session=%2Fx%2Fs.jsonl")).toEqual({ sessionFile: "/x/s.jsonl", pane: 0 });
	});

	test("rejects malformed queries", () => {
		const ok = "v=1&pane=0&session=%2Fx%2Fs.jsonl";
		for (const query of [
			"",
			"v=2&pane=0&session=%2Fx%2Fs.jsonl",
			"v=1&pane=-1&session=%2Fx%2Fs.jsonl",
			"v=1&pane=01&session=%2Fx%2Fs.jsonl",
			"v=1&pane=%2B1&session=%2Fx%2Fs.jsonl",
			"v=1&pane=1e2&session=%2Fx%2Fs.jsonl",
			"v=1&session=%2Fx%2Fs.jsonl",
			`${ok}&host=`,
			`${ok}&pane=1`,
			`${ok}&extra=1`,
			`${ok}&host=-oX`,
			`${ok}&host=dev%20box`,
		]) {
			expect(parse(query)).toBeUndefined();
		}
	});
});

describe("ternOpenUrl", () => {
	const link = buildTernOmpLink({ sessionFile: "/tmp/s.jsonl", host: "devbox" }) ?? "";
	const query = "v=1&pane=0&session=%2Ftmp%2Fs.jsonl&host=devbox";

	test("joins the base without double slashes", () => {
		expect(ternOpenUrl("https://board.example.com", link)).toBe(`https://board.example.com/tern/omp?${query}`);
		expect(ternOpenUrl("https://board.example.com/board", link)).toBe(
			`https://board.example.com/board/tern/omp?${query}`,
		);
		expect(ternOpenUrl("https://board.example.com/base/", link)).toBe(
			`https://board.example.com/base/tern/omp?${query}`,
		);
	});
});

describe("config.tern.openBase", () => {
	const dashboard = { port: 7331, allowedHosts: ["board.example.com"] };

	const load = (extra: Record<string, unknown>) => {
		const home = makeHome("jabbu-tern-open-");
		try {
			const path = join(home.dir, "config.json");
			const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			writeFileSync(path, JSON.stringify({ ...base, ...extra }), { mode: 0o600 });
			return loadConfig(home.dir);
		} finally {
			home.remove();
		}
	};

	test("rejects non-https, credentialed, query, fragment, empty and non-string values", () => {
		for (const openBase of [
			"http://board.example.com",
			"https://u:p@board.example.com",
			"https://board.example.com/?q=1",
			"https://board.example.com/#f",
			"",
			3,
		]) {
			expect(() => load({ dashboard, tern: { openBase } })).toThrow("tern.openBase");
		}
	});

	test("requires the base host in dashboard.allowedHosts", () => {
		expect(() => load({ dashboard, tern: { openBase: "https://other.example.com" } })).toThrow("tern.openBase");
		expect(() => load({ tern: { openBase: "https://board.example.com" } })).toThrow("tern.openBase");
		expect(() => load({ dashboard: { port: 7331 }, tern: { openBase: "https://board.example.com" } })).toThrow(
			"tern.openBase",
		);
	});

	test("loads a valid base unchanged", () => {
		const openBase = "https://board.example.com/base/";
		expect(load({ dashboard, tern: { openBase } }).tern?.openBase).toBe(openBase);
	});

	test("ternOf validates openBase on its own", () => {
		const configPath = "/home/bot/config.json";
		expect(ternOf(configPath, { openBase: "https://board.example.com" })).toEqual({
			openBase: "https://board.example.com",
		});
		expect(() => ternOf(configPath, { openBase: "ftp://board.example.com" })).toThrow("tern.openBase");
		expect(() => ternOf(configPath, { openBase: "not a url" })).toThrow("tern.openBase");
	});
});

describe("https relay footer", () => {
	const open = ternOpenUrl(
		"https://board.example.com",
		buildTernOmpLink({ sessionFile: "/tmp/session_under_score.jsonl", host: "devbox" }) ?? "",
	);
	const suffix = `\n-# [Tern에서 열기](<${open}>)`;

	test("renders a clickable link on the last part", () => {
		const parts = renderDiscordMessages("답변", false, "✅ 00:05", open);
		const last = parts[parts.length - 1]?.content ?? "";
		expect(last.endsWith(`\n_✅ 00:05_${suffix}`)).toBe(true);
		expect(last).not.toContain("tern://");
		expect(open).toContain("&host=devbox");
	});

	test("appends at exactly 2000 characters and skips at 2001", () => {
		const fits = "a".repeat(2000 - suffix.length);
		expect(withTernLink(fits, open)).toBe(`${fits}${suffix}`);
		expect(withTernLink(fits, open).length).toBe(2000);
		const over = "a".repeat(2001 - suffix.length);
		expect(withTernLink(over, open)).toBe(over);
	});
});

describe("deliverySources ternLink openBase", () => {
	const tempDir = useTempDirs();
	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD_REF = "300000000000000001:400000000000000001";

	test("uses the https relay URL for normal omp answers only", () => {
		const store = openBotStore(join(tempDir("jabbu-tern-open-store-"), "jabbu.db"), { now: () => 1_000_000 });
		try {
			const sessionDir = tempDir("jabbu-tern-open-sessions-");
			const sessionFile = join(sessionDir, "s.jsonl");
			writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n');
			store.ensureOrigin(CHANNEL, sessionDir);
			const tern = { host: "devbox", linkInFooter: true, openBase: "https://board.example.com/board" };
			const make = (over: Record<string, unknown> = {}) =>
				deliverySources(
					store as unknown as DaemonStore,
					{ channels: { discord: { ownerUserId: OWNER } }, tern, ...over } as unknown as JabbuConfig,
					() => {},
				)("discord");
			const claim = (source: DeliverySource, opRef: string): DeliveryItem => {
				store.recordAnswer({ originKey: CHANNEL, opRef, threadRef: THREAD_REF, parts: ["답변"] });
				const [row] = source.claimDue() as DeliveryItem[];
				if (row === undefined) throw new Error("expected a due delivery");
				store.confirmDelivery(row.deliveryId);
				return row;
			};
			const raw = buildTernOmpLink({ sessionFile, host: "devbox" }) ?? "";
			expect(claim(make(), "op-x").ternLink).toBe(
				`https://board.example.com/board/tern/omp?${raw.slice("tern://omp?".length)}`,
			);
			expect(claim(make(), "op-x:interim:0").ternLink).toBeUndefined();
			expect(claim(make({ agent: "agy" }), "op-y").ternLink).toBeUndefined();
		} finally {
			store.close();
		}
	});
});
