// Which host tools each origin kind is offered. The owner-DM persona session alone gets the monitor tools, and the
// lane board exists only where lanes run: the set is fixed for a child's life, so a tool schema a session never uses
// is prompt tokens (and a wrong prompt line) on every first call of that session.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { laneOriginKey } from "../src/core/origin-prefixes";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { hostToolsFor } from "../src/daemon/daemon-host-tools";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";

// gitleaks:allow (fake snowflakes below)
const LANE_CH = "300000000000000002";
const ROOT_TS = "300000000000000003";
const PEER = "300000000000000004";
const PEER_MESSAGE = "300000000000000005";

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
const THREAD_ORIGIN = `${CHANNEL_ORIGIN}/t/${ROOT_TS}`;
const LANE = laneOriginKey("scope");

/** `buildHostTools` order: dispatch (chat only), upload, approval. */
const CHAT_BASE = ["jabbu_dispatch", "discord_send_file", "jabbu_request_approval"];
const MONITORS = ["jabbu_monitor_add", "jabbu_monitor_list", "jabbu_monitor_remove"];
const BOARD = ["jabbu_board_post", "jabbu_board_read"];

const sorted = (names: readonly string[]): string[] => [...names].sort();
const log = createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact });

let home: TestHome;
let daemon: Daemon;

/** The test home's config with a server lane channel, so a channel origin can open a lane too. */
function configWithLaneChannel(): JabbuConfig {
	const discord = home.config.channels.discord as NonNullable<JabbuConfig["channels"]["discord"]>;
	return {
		...home.config,
		channels: { ...home.config.channels, discord: { ...discord, laneChannelId: LANE_CH } },
	};
}

beforeEach(async () => {
	home = makeHome("jabbu-host-tools-scope-");
	const sessions = new FakeSessionStore();
	daemon = testDaemon({
		config: configWithLaneChannel(),
		channels: [discordBinding(new WaitingDiscordTransport())],
		log,
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await daemon.start();
});

afterEach(async () => {
	await daemon.stop();
	home.remove();
});

const names = (originKey: string): string[] => daemon.hostToolsFor(originKey).map((tool) => tool.name);

describe("host tool scope by origin kind", () => {
	test("the owner DM gets the monitors, the work start, the board and onboarding", () => {
		expect(sorted(names(DM_ORIGIN))).toEqual(
			sorted([...CHAT_BASE, ...MONITORS, "jabbu_work_start", ...BOARD, "jabbu_onboarding"]),
		);
	});

	test("a server channel body keeps work start, upload, approval and the board, and gets no monitor tools", () => {
		expect(sorted(names(CHANNEL_ORIGIN))).toEqual(
			sorted([...CHAT_BASE, "jabbu_work_start", ...BOARD, "jabbu_onboarding"]),
		);
	});

	test("a thread keeps the same chat tools as its channel, and gets no monitor tools", () => {
		expect(sorted(names(THREAD_ORIGIN))).toEqual(
			sorted([...CHAT_BASE, "jabbu_work_start", ...BOARD, "jabbu_onboarding"]),
		);
	});

	test("a lane gets its own tools and the board, never work start or monitor tools", () => {
		if (daemon.store === undefined) throw new Error("store missing");
		daemon.store.insertLane({
			name: "scope",
			title: "scope check",
			threadRef: `${LANE_CH}:${ROOT_TS}`,
			originKey: LANE,
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", "scope"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		const laneNames = names(LANE);
		expect(sorted(laneNames)).toEqual(
			sorted(["discord_send_file", "jabbu_request_approval", "jabbu_lane_progress", "jabbu_claim_done", ...BOARD]),
		);
	});

	test("a peer-touched conversation is offered the reduced base set only, monitors included", () => {
		if (daemon.store === undefined) throw new Error("store missing");
		daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
		daemon.store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: PEER_MESSAGE,
			textRef: "peer bot ask",
			threadRef: `${OWNER_DM}:-`,
			peerUserId: PEER,
		});
		expect(names(DM_ORIGIN)).toEqual(CHAT_BASE);
	});

	test("without lanes a context gets no board tools; the owner DM keeps its monitors", () => {
		if (daemon.store === undefined) throw new Error("store missing");
		const ctx = {
			options: { config: configWithLaneChannel(), channels: [] } as unknown as DaemonOptions,
			clock: { now: () => 0 },
			log,
			store: daemon.store,
			channels: {},
			broker: {},
			lanes: undefined,
		} as unknown as DaemonContext;
		const toolsOf = (originKey: string) => hostToolsFor(ctx, originKey).map((tool) => tool.name);
		expect(sorted(toolsOf(CHANNEL_ORIGIN))).toEqual(sorted([...CHAT_BASE, "jabbu_onboarding"]));
		expect(sorted(toolsOf(DM_ORIGIN))).toEqual(sorted([...CHAT_BASE, ...MONITORS, "jabbu_onboarding"]));
	});
});
